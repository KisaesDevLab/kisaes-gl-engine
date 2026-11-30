// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { z } from 'zod';
import { currencyAmountIssue } from '../utils/currency-amount.js';

export const dailySalesSectionEnum = z.enum([
  'sales', 'tax', 'tips', 'discount', 'payment', 'payout', 'other',
]);
export const dailySalesSideEnum = z.enum(['debit', 'credit']);

// Amounts are decimal strings only (U-57): a JSON number is refused with
// 400 so a float never reaches the ledger. Optionally signed, at most four
// places (the scale of every money column).
const money = z.string().trim().regex(/^-?\d{1,15}(\.\d{1,4})?$/, 'Amount must be a decimal string with at most 4 decimal places')
  .superRefine(currencyAmountIssue); // whole cents (U-303)

// ── Templates ──────────────────────────────────────────────────
export const createDailySalesTemplateSchema = z.object({
  name: z.string().min(1).max(255),
  // Seed line definitions from a preset on create (optional).
  presetType: z.enum(['custom', 'restaurant', 'retail']).optional(),
  defaultTagId: z.string().uuid().nullable().optional(),
});
export type CreateDailySalesTemplateInput = z.infer<typeof createDailySalesTemplateSchema>;

export const updateDailySalesTemplateSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  defaultTagId: z.string().uuid().nullable().optional(),
  isActive: z.boolean().optional(),
});
export type UpdateDailySalesTemplateInput = z.infer<typeof updateDailySalesTemplateSchema>;

// Copy a template (header + active lines). Name defaults to "<name> (copy)".
export const duplicateDailySalesTemplateSchema = z.object({
  name: z.string().min(1).max(255).optional(),
});
export type DuplicateDailySalesTemplateInput = z.infer<typeof duplicateDailySalesTemplateSchema>;

export const dailySalesTemplateLineSchema = z.object({
  id: z.string().uuid().optional(),
  section: dailySalesSectionEnum,
  label: z.string().min(1).max(120),
  accountId: z.string().uuid().nullable().optional(),
  tagId: z.string().uuid().nullable().optional(),
  normalSide: dailySalesSideEnum,
  sortOrder: z.number().int().min(0).default(0),
  isRequired: z.boolean().optional().default(false),
  allowTag: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  // U-149 (daily-sales-tax-v1): a tax line linked to a sales tax (one per
  // template; posted to Sales Tax Payable), and a sales line's tax code
  // (none = taxable).
  salesTaxId: z.string().uuid().nullable().optional(),
  taxCodeId: z.string().uuid().nullable().optional(),
});
export type DailySalesTemplateLineInput = z.infer<typeof dailySalesTemplateLineSchema>;

// Bulk-replace the template's line definitions.
export const replaceDailySalesTemplateLinesSchema = z.object({
  lines: z.array(dailySalesTemplateLineSchema).max(200),
});

// ── Entries ────────────────────────────────────────────────────
const entryValueSchema = z.object({
  templateLineId: z.string().uuid(),
  amount: money,
  tagId: z.string().uuid().nullable().optional(),
});

export const createDailySalesEntrySchema = z.object({
  templateId: z.string().uuid(),
  businessDate: z.string().min(1).max(20),
  tagId: z.string().uuid().nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  values: z.array(entryValueSchema).max(200).default([]),
  // Files uploaded on the new-entry screen before the draft exists sit
  // under attachable_type 'draft' with this id; creating the draft moves
  // them onto the entry (and posting moves them onto the journal entry).
  draftAttachmentId: z.string().uuid().optional(),
});
export type CreateDailySalesEntryInput = z.infer<typeof createDailySalesEntrySchema>;

export const updateDailySalesEntrySchema = z.object({
  businessDate: z.string().min(1).max(20).optional(),
  tagId: z.string().uuid().nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  values: z.array(entryValueSchema).max(200).optional(),
});
export type UpdateDailySalesEntryInput = z.infer<typeof updateDailySalesEntrySchema>;

// Live balance/over-short preview for unsaved values.
export const previewDailySalesEntrySchema = z.object({
  templateId: z.string().uuid(),
  values: z.array(entryValueSchema).max(200).default([]),
});
export type PreviewDailySalesEntryInput = z.infer<typeof previewDailySalesEntrySchema>;

export const DAILY_SALES_ENTRY_SORT_KEYS = ['businessDate', 'templateName', 'totalSales', 'totalTax', 'overShortAmount', 'status'] as const;

export const dailySalesEntriesFilterSchema = z.object({
  status: z.enum(['draft', 'posted', 'void']).optional(),
  templateId: z.string().uuid().optional(),
  from: z.string().max(20).optional(),
  to: z.string().max(20).optional(),
  // Server-side column sort (the list paginates). Default: business date desc.
  sortBy: z.enum(DAILY_SALES_ENTRY_SORT_KEYS).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
