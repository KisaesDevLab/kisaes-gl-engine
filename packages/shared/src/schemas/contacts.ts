// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { z } from 'zod';
import { customValuesSchema } from './custom-fields.js';
import { currencyAmountIssue } from '../utils/currency-amount.js';
import { sortBySchema, sortDirSchema } from './list-view.js';

const contactTypes = ['customer', 'vendor', 'both'] as const;

// A markup percent (U-128): "0" to "1000", at most 4 places ("10" = 10 %).
export const markupPercentSchema = z.string()
  .regex(/^\d{1,4}(\.\d{1,4})?$/, 'A percent from 0 to 1000 with at most 4 decimal places, such as 10 for 10 %')
  .refine((v) => Number(v) <= 1000, 'The markup percent must be at most 1000');

export const createContactSchema = z.object({
  contactType: z.enum(contactTypes),
  displayName: z.string().min(1, 'Display name is required').max(255),
  companyName: z.string().max(255).nullish(),
  firstName: z.string().max(100).nullish(),
  lastName: z.string().max(100).nullish(),
  email: z.string().email().max(255).nullish().or(z.literal('')),
  phone: z.string().max(30).nullish(),
  billingLine1: z.string().max(255).nullish(),
  billingLine2: z.string().max(255).nullish(),
  billingCity: z.string().max(100).nullish(),
  billingState: z.string().max(50).nullish(),
  billingZip: z.string().max(20).nullish(),
  billingCountry: z.string().max(3).default('US'),
  shippingLine1: z.string().max(255).nullish(),
  shippingLine2: z.string().max(255).nullish(),
  shippingCity: z.string().max(100).nullish(),
  shippingState: z.string().max(50).nullish(),
  shippingZip: z.string().max(20).nullish(),
  shippingCountry: z.string().max(3).default('US'),
  defaultPaymentTerms: z.string().max(50).nullish(),
  // Vendor custom terms (U-86, bill-terms-v1): days to the due date and an
  // optional early-payment discount, used when defaultPaymentTerms is
  // 'custom' and the bill sends no terms of its own.
  defaultTermsDays: z.number().int().min(0).max(3650).nullish(),
  defaultDiscountPercent: z.string().regex(/^\d{1,2}(\.\d{1,4})?$/, 'A percent with at most 4 decimal places')
    .refine((v) => /[1-9]/.test(v), 'The discount percent must be greater than 0').nullish(),
  defaultDiscountDays: z.number().int().min(0).max(365).nullish(),
  openingBalance: z.string().superRefine(currencyAmountIssue).default('0'),
  openingBalanceDate: z.string().nullish(),
  defaultExpenseAccountId: z.string().uuid().nullish(),
  // The client's price level (U-40, price-levels-v1); null clears it.
  priceLevelId: z.string().uuid().nullish(),
  // Custom fields (custom-fields-v1): values keyed by field id; a key sent
  // sets or (null / "") clears that value, keys left out keep theirs.
  customValues: customValuesSchema.optional(),
  // Suggested markup on the client's billable costs (U-128, billable-costs-v1),
  // a percent ("10" = 10 %), 0 to 1000, at most 4 places; null clears it.
  defaultMarkupPercent: markupPercentSchema.nullish(),
  // The invoice layout the client's new invoices start on (U-130,
  // invoice-layouts-v1): a layout of the company, not archived; null clears it.
  defaultInvoiceLayoutId: z.string().uuid().nullish(),
  // Sales tax (U-147): the client's default sales tax item or group and its
  // tax code (a non-taxable code makes the client's lines non-taxable).
  defaultSalesTaxId: z.string().uuid().nullish(),
  taxCodeId: z.string().uuid().nullish(),
  taxId: z.string().max(30).nullish(),
  // Free text on purpose — vendor account numbers carry dashes, letters and
  // leading zeros. Trimmed so a stray space doesn't print on the check.
  vendorAccountNumber: z.string().trim().max(50).nullish(),
  is1099Eligible: z.boolean().default(false),
  notes: z.string().nullish(),
  // ADR 0XY: vendor-scoped default tag. Set on any contact; the resolver
  // only reads it when the contact is contact_type in ('vendor','both').
  defaultTagId: z.string().uuid().nullable().optional(),
});

export const updateContactSchema = z.object({
  contactType: z.enum(contactTypes).optional(),
  displayName: z.string().min(1).max(255).optional(),
  companyName: z.string().max(255).nullish(),
  firstName: z.string().max(100).nullish(),
  lastName: z.string().max(100).nullish(),
  email: z.string().email().max(255).nullish().or(z.literal('')),
  phone: z.string().max(30).nullish(),
  billingLine1: z.string().max(255).nullish(),
  billingLine2: z.string().max(255).nullish(),
  billingCity: z.string().max(100).nullish(),
  billingState: z.string().max(50).nullish(),
  billingZip: z.string().max(20).nullish(),
  billingCountry: z.string().max(3).optional(),
  shippingLine1: z.string().max(255).nullish(),
  shippingLine2: z.string().max(255).nullish(),
  shippingCity: z.string().max(100).nullish(),
  shippingState: z.string().max(50).nullish(),
  shippingZip: z.string().max(20).nullish(),
  shippingCountry: z.string().max(3).optional(),
  defaultPaymentTerms: z.string().max(50).nullish(),
  // Vendor custom terms (U-86, bill-terms-v1): days to the due date and an
  // optional early-payment discount, used when defaultPaymentTerms is
  // 'custom' and the bill sends no terms of its own.
  defaultTermsDays: z.number().int().min(0).max(3650).nullish(),
  defaultDiscountPercent: z.string().regex(/^\d{1,2}(\.\d{1,4})?$/, 'A percent with at most 4 decimal places')
    .refine((v) => /[1-9]/.test(v), 'The discount percent must be greater than 0').nullish(),
  defaultDiscountDays: z.number().int().min(0).max(365).nullish(),
  defaultExpenseAccountId: z.string().uuid().nullish(),
  // The client's price level (U-40, price-levels-v1); null clears it.
  priceLevelId: z.string().uuid().nullish(),
  // Custom fields (custom-fields-v1): values keyed by field id; a key sent
  // sets or (null / "") clears that value, keys left out keep theirs.
  customValues: customValuesSchema.optional(),
  // Suggested markup on the client's billable costs (U-128, billable-costs-v1),
  // a percent ("10" = 10 %), 0 to 1000, at most 4 places; null clears it.
  defaultMarkupPercent: markupPercentSchema.nullish(),
  // The invoice layout the client's new invoices start on (U-130,
  // invoice-layouts-v1): a layout of the company, not archived; null clears it.
  defaultInvoiceLayoutId: z.string().uuid().nullish(),
  // Sales tax (U-147): the client's default sales tax item or group and its
  // tax code (a non-taxable code makes the client's lines non-taxable).
  defaultSalesTaxId: z.string().uuid().nullish(),
  taxCodeId: z.string().uuid().nullish(),
  taxId: z.string().max(30).nullish(),
  // Free text on purpose — vendor account numbers carry dashes, letters and
  // leading zeros. Trimmed so a stray space doesn't print on the check.
  vendorAccountNumber: z.string().trim().max(50).nullish(),
  is1099Eligible: z.boolean().optional(),
  notes: z.string().nullish(),
  isActive: z.boolean().optional(),
  defaultTagId: z.string().uuid().nullable().optional(),
});

export const contactSortKeys = ['name', 'type', 'email', 'phone', 'status'] as const;

export const contactFiltersSchema = z.object({
  contactType: z.enum(contactTypes).optional(),
  isActive: z.preprocess((v) => v === 'true' ? true : v === 'false' ? false : v, z.boolean().optional()),
  search: z.string().optional(),
  // Server-side column sort: the list paginates.
  sortBy: sortBySchema(contactSortKeys),
  sortDir: sortDirSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const mergeContactsSchema = z.object({
  sourceId: z.string().uuid(),
  targetId: z.string().uuid(),
});

// Bulk-set the customer/vendor/both type on many contacts at once.
export const bulkUpdateContactTypeSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(1000),
  contactType: z.enum(contactTypes),
});

// CSV-import body for POST /contacts/import. Rows arrive as partial
// records; the service resolves displayName + contactType per row.
export const contactsImportRowSchema = z.object({
  displayName: z.string().min(1).max(255),
  companyName: z.string().max(255).optional(),
  firstName: z.string().max(100).optional(),
  lastName: z.string().max(100).optional(),
  email: z.string().email().max(255).optional().or(z.literal('')),
  phone: z.string().max(30).optional(),
  billingLine1: z.string().max(255).optional(),
  billingCity: z.string().max(100).optional(),
  billingState: z.string().max(50).optional(),
  billingZip: z.string().max(20).optional(),
  billingCountry: z.string().max(3).optional(),
  taxId: z.string().max(30).optional(),
  notes: z.string().max(4000).optional(),
});

export const contactsImportSchema = z.object({
  contacts: z.array(contactsImportRowSchema).min(1).max(10_000),
  contactType: z.enum(contactTypes).optional(),
});
export type ContactsImportInput = z.infer<typeof contactsImportSchema>;
