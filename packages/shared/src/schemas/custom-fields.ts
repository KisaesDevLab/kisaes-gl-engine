// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { z } from 'zod';

// Custom fields (U-328 / ClientLedger U-338, custom-fields-v1). A company
// defines its own fields for customers, vendors, items and the lines of its
// forms. Values are reporting only: they post nothing and are never money.
//
// Kinds: text (at most 255 characters), number (a decimal string with at
// most 12 integer digits and 4 places; never a float, never summed as
// money), date (YYYY-MM-DD), yes_no (true / false) and choice (one of the
// field's choices). A value map is keyed by field id; null or "" clears a
// value.

export const CUSTOM_FIELD_APPLIES_TO = ['customer', 'vendor', 'item', 'line'] as const;
export type CustomFieldAppliesTo = (typeof CUSTOM_FIELD_APPLIES_TO)[number];

export const CUSTOM_FIELD_KINDS = ['text', 'number', 'date', 'yes_no', 'choice'] as const;
export type CustomFieldKind = (typeof CUSTOM_FIELD_KINDS)[number];

/** The forms a line field can show on (sales and purchase forms, journal entries). */
export const CUSTOM_FIELD_LINE_FORMS = [
  'invoice', 'sales_receipt', 'credit_memo', 'bill', 'vendor_credit', 'check', 'expense', 'journal_entry',
] as const;
export type CustomFieldLineForm = (typeof CUSTOM_FIELD_LINE_FORMS)[number];

/** Active (not archived) fields per company and kind of record (Q-P47b). */
export const CUSTOM_FIELD_LIMIT = 15;
export const CUSTOM_FIELD_TEXT_MAX = 255;
export const CUSTOM_FIELD_CHOICES_MAX = 50;

/** A custom number: at most 12 integer digits and 4 places. */
export const CUSTOM_NUMBER_RE = /^-?\d{1,12}(\.\d{1,4})?$/;
export const CUSTOM_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const choiceSchema = z.string().trim().min(1, 'A choice can’t be empty').max(60);
const choicesSchema = z.array(choiceSchema).min(1, 'A pick-list needs at least one choice').max(CUSTOM_FIELD_CHOICES_MAX)
  .refine((xs) => new Set(xs.map((x) => x.toLowerCase())).size === xs.length, 'Each choice can be listed once');
const lineFormsSchema = z.array(z.enum(CUSTOM_FIELD_LINE_FORMS)).max(CUSTOM_FIELD_LINE_FORMS.length)
  .refine((xs) => new Set(xs).size === xs.length, 'Each form can be listed once');

export const createCustomFieldSchema = z.object({
  appliesTo: z.enum(CUSTOM_FIELD_APPLIES_TO),
  name: z.string().trim().min(1, 'Name is required').max(60),
  kind: z.enum(CUSTOM_FIELD_KINDS),
  /** choice fields only: the pick-list, in order. */
  choices: choicesSchema.optional(),
  /** line fields only: the forms that show it (left out: every line form). */
  lineForms: lineFormsSchema.optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
}).superRefine((v, ctx) => {
  if (v.kind === 'choice' && !v.choices) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['choices'], message: 'A pick-list needs its choices' });
  if (v.kind !== 'choice' && v.choices) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['choices'], message: 'Only a pick-list has choices' });
  if (v.appliesTo !== 'line' && v.lineForms) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lineForms'], message: 'Only a line field has forms' });
});

/** The kind and what a field applies to never change; omitted fields keep their values. */
export const updateCustomFieldSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  choices: choicesSchema.optional(),
  lineForms: lineFormsSchema.optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
  isArchived: z.boolean().optional(),
});

const boolParam = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().optional());

export const customFieldFiltersSchema = z.object({
  appliesTo: z.enum(CUSTOM_FIELD_APPLIES_TO).optional(),
  includeArchived: boolParam,
});

/** One value as sent: text, number and date as strings, yes/no as a boolean; null or "" clears it. */
export const customFieldValueSchema = z.union([z.string().max(CUSTOM_FIELD_TEXT_MAX), z.boolean(), z.null()]);

/** A value map keyed by field id. */
export const customValuesSchema = z.record(z.string().uuid(), customFieldValueSchema)
  .refine((m) => Object.keys(m).length <= 4 * CUSTOM_FIELD_LIMIT, 'Too many custom values');

export type CreateCustomFieldInput = z.infer<typeof createCustomFieldSchema>;
export type UpdateCustomFieldInput = z.infer<typeof updateCustomFieldSchema>;
export type CustomFieldFilters = z.infer<typeof customFieldFiltersSchema>;
export type CustomValuesInput = z.infer<typeof customValuesSchema>;
/** A stored value map: numbers and dates as strings, yes/no as booleans; no empty values. */
export type CustomValues = Record<string, string | boolean>;
