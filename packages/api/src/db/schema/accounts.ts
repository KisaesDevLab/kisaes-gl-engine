// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, varchar, char, text, decimal, boolean, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id'),
  accountNumber: varchar('account_number', { length: 20 }),
  name: varchar('name', { length: 255 }).notNull(),
  accountType: varchar('account_type', { length: 20 }).notNull(),
  detailType: varchar('detail_type', { length: 100 }),
  description: text('description'),
  isActive: boolean('is_active').default(true),
  isSystem: boolean('is_system').default(false),
  systemTag: varchar('system_tag', { length: 50 }),
  // Standard account tag (migration 0311): an everyday starter-chart account
  // a Global rule can find at another client. Set only when a chart is seeded
  // from a template; cleared when the account's type changes.
  standardTag: varchar('standard_tag', { length: 50 }),
  parentId: uuid('parent_id'),
  balance: decimal('balance', { precision: 19, scale: 4 }).default('0'),
  // Last four digits of a credit card account (U-92, migration 0233): four
  // digits or null, only on detail type credit_card (accounts.service).
  cardLast4: char('card_last4', { length: 4 }),
  // Sensitive account (U-33, migration 0278): hidden, with its sub-accounts,
  // from anyone without the `sensitive_accounts` right. Set only through
  // PUT /accounts/:id/sensitive (Admin); create/update/bulk ignore it.
  isSensitive: boolean('is_sensitive').notNull().default(false),
  // U-261 (migration 0282): the Bulk Import batch that created this row (undo finds it by this).
  importBatchId: uuid('import_batch_id'),
  // Merged accounts (account-merge-guard-v1, U-356, migration 0314): the account
  // this one was merged into. Set by the merge with isActive false; a merged
  // account takes no new postings or references (409 ACCOUNT_MERGED) and can
  // not be made active again. A soft reference like parent_id (no FK).
  mergedIntoId: uuid('merged_into_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  tenantIdx: index('idx_accounts_tenant').on(table.tenantId),
  typeIdx: index('idx_accounts_type').on(table.tenantId, table.accountType),
  systemTagIdx: index('idx_accounts_system_tag').on(table.tenantId, table.systemTag),
  standardTagIdx: index('idx_accounts_standard_tag').on(table.tenantId, table.standardTag),
  tenantAccountNumberIdx: uniqueIndex('idx_accounts_tenant_number').on(table.tenantId, table.accountNumber),
}));
