// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, varchar, text, boolean, integer, date, timestamp, index } from 'drizzle-orm/pg-core';
import { contacts } from './contacts.js';

// Projects (projects-v1, migration 0308; ClientLedger U-35). A company's own
// list of project types, and each customer's projects. transactions,
// journal_lines and template_transaction_lines carry project_id (RESTRICT
// FKs, so a used project can't be deleted). Unique name indexes are
// expression indexes in the migration (lower(name)).
export const projectTypes = pgTable('project_types', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id'),
  name: varchar('name', { length: 60 }).notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const PROJECT_STATUSES = ['not_started', 'in_progress', 'on_hold', 'done'] as const;

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id'),
  customerId: uuid('customer_id').notNull().references(() => contacts.id, { onDelete: 'restrict' }),
  name: varchar('name', { length: 100 }).notNull(),
  // not_started | in_progress | on_hold | done (Q-P47j)
  status: varchar('status', { length: 20 }).notNull().default('in_progress'),
  projectTypeId: uuid('project_type_id').references(() => projectTypes.id, { onDelete: 'restrict' }),
  startDate: date('start_date'),
  endDate: date('end_date'),
  description: text('description'),
  isActive: boolean('is_active').notNull().default(true),
  // The history import that made it (U-35 review S10); undo deletes it with the batch.
  importBatchId: uuid('import_batch_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  tenantIdx: index('idx_projects_tenant').on(table.tenantId, table.companyId, table.isActive),
}));
