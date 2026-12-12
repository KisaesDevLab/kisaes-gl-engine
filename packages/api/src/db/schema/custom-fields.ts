// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, varchar, boolean, integer, jsonb, timestamp, index } from 'drizzle-orm/pg-core';

// Custom fields (custom-fields-v1, migration 0305): a company's own fields
// for customers, vendors, items and form lines. Values live in the
// custom_values jsonb of contacts, items and journal_lines, keyed by this
// table's id. Soft references, no FK (like price_levels).
export const customFields = pgTable('custom_fields', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id'),
  // customer | vendor | item | line
  appliesTo: varchar('applies_to', { length: 20 }).notNull(),
  name: varchar('name', { length: 60 }).notNull(),
  // text | number | date | yes_no | choice
  kind: varchar('kind', { length: 20 }).notNull(),
  // choice fields: the pick-list, in order (a JSON array of strings).
  choices: jsonb('choices').$type<string[]>(),
  // line fields: the forms that show it (null = every line form).
  lineForms: jsonb('line_forms').$type<string[]>(),
  sortOrder: integer('sort_order').notNull().default(0),
  isArchived: boolean('is_archived').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  tenantIdx: index('idx_custom_fields_tenant').on(table.tenantId, table.companyId, table.appliesTo),
}));
