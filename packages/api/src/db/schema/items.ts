// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, varchar, text, decimal, boolean, integer, timestamp, date, index, uniqueIndex, jsonb } from 'drizzle-orm/pg-core';

export const items = pgTable('items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id'),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  // A discount item without discountPercent: the amount off (U-39a).
  unitPrice: decimal('unit_price', { precision: 19, scale: 4 }),
  // Sales item kind (U-39a, item-kinds-sales-v1, migration 0243).
  // inventory_part added by U-39b (item-types-v1, migration 0258).
  // group added by U-339 (item-groups-v1, migration 0307).
  itemType: varchar('item_type', { length: 20 }).$type<'service' | 'non_inventory' | 'other_charge' | 'discount' | 'subtotal' | 'inventory_part' | 'group'>().notNull().default('service'),
  // A group item's default for new sales lines: print its members (true) or one line (false). NULL on other kinds.
  printMembers: boolean('print_members'),
  // A discount item's percent off, 0 < p <= 100 (U-39a).
  discountPercent: decimal('discount_percent', { precision: 7, scale: 4 }),
  incomeAccountId: uuid('income_account_id').notNull(),
  isTaxable: boolean('is_taxable').default(true),
  // The item's sales tax code (U-147, migration 0252); NULL = from isTaxable.
  taxCodeId: uuid('tax_code_id'),
  isActive: boolean('is_active').default(true),
  // ADR 0XY: default tag applied to new journal lines that reference this item.
  defaultTagId: uuid('default_tag_id'),
  // Purchase side on every kind (U-39b, item-types-v1, migration 0258).
  purchaseDescription: text('purchase_description'),
  purchaseCost: decimal('purchase_cost', { precision: 19, scale: 4 }),
  expenseAccountId: uuid('expense_account_id'),
  preferredVendorId: uuid('preferred_vendor_id'),
  // Inventory parts: asset and COGS accounts (required on a part), reorder
  // point and quantity (NULL = none), a display unit label (Q-P24i).
  assetAccountId: uuid('asset_account_id'),
  cogsAccountId: uuid('cogs_account_id'),
  reorderPoint: decimal('reorder_point', { precision: 12, scale: 4 }),
  reorderQuantity: decimal('reorder_quantity', { precision: 12, scale: 4 }),
  unitLabel: varchar('unit_label', { length: 10 }),
  // Units of measure (U-161, migration 0260): the item's unit set and its
  // default purchase / sale units (NULL = the base unit). unitLabel stays the
  // display unit of an item without a set.
  unitSetId: uuid('unit_set_id'),
  // Custom field values (custom-fields-v1, migration 0305): keyed by custom_fields.id;
  // numbers and dates as strings, yes/no as booleans. NULL = none.
  customValues: jsonb('custom_values').$type<Record<string, string | boolean>>(),
  defaultPurchaseUnitId: uuid('default_purchase_unit_id'),
  defaultSaleUnitId: uuid('default_sale_unit_id'),
  // U-261 (migration 0282): the Bulk Import batch that created this item.
  importBatchId: uuid('import_batch_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  tenantIdx: index('idx_items_tenant').on(table.tenantId),
  activeIdx: index('idx_items_active').on(table.tenantId, table.isActive),
  nameIdx: uniqueIndex('idx_items_tenant_name').on(table.tenantId, table.name),
  defaultTagIdx: index('idx_items_default_tag_id').on(table.defaultTagId),
}));

/**
 * A group item's members (item-groups-v1, U-339, migration 0307), in
 * `position` order: up to 50, one level, each with its quantity per one of
 * the group. The group row's delete takes its members (CASCADE); an item
 * that is a member can't be deleted (RESTRICT).
 */
export const itemGroupMembers = pgTable('item_group_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  groupItemId: uuid('group_item_id').notNull(),
  memberItemId: uuid('member_item_id').notNull(),
  quantity: decimal('quantity', { precision: 12, scale: 4 }).notNull(),
  position: integer('position').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  groupIdx: uniqueIndex('idx_item_group_members_group_position').on(table.groupItemId, table.position),
  memberIdx: index('idx_item_group_members_member').on(table.memberItemId),
  tenantIdx: index('idx_item_group_members_tenant').on(table.tenantId),
}));

export const paymentApplications = pgTable('payment_applications', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id'),
  paymentId: uuid('payment_id').notNull(),
  invoiceId: uuid('invoice_id').notNull(),
  amount: decimal('amount', { precision: 19, scale: 4 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  // U-132 (migration 0247): rows are never deleted. A void, unapply or edit
  // sets voidedAt; a bounce (returned_payment) sets reversedByTxnId. A live
  // application has both NULL.
  voidedAt: timestamp('voided_at', { withTimezone: true }),
  reversedByTxnId: uuid('reversed_by_txn_id'),
  // U-133 / U-134 (migration 0248): the write-off and the early-payment
  // discount settled with the cash (each Dr its account, Cr A/R).
  writeOffAmount: decimal('write_off_amount', { precision: 19, scale: 4 }).notNull().default('0'),
  writeOffAccountId: uuid('write_off_account_id'),
  discountAmount: decimal('discount_amount', { precision: 19, scale: 4 }).notNull().default('0'),
  discountAccountId: uuid('discount_account_id'),
  // A credit applied after its payment: when, and inside which payment
  // (NULL for POST /payments/:id/apply). NULL appliedDate = with the payment.
  appliedDate: date('applied_date'),
  appliedInTxnId: uuid('applied_in_txn_id'),
}, (table) => ({
  paymentIdx: index('idx_pa_payment').on(table.paymentId),
  invoiceIdx: index('idx_pa_invoice').on(table.invoiceId),
  // U-155 (migration 0257): tenant-scoped reads of the cash-basis ledger.
  tenantIdx: index('idx_pa_tenant').on(table.tenantId),
}));

export const depositLines = pgTable('deposit_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  depositId: uuid('deposit_id').notNull(),
  sourceTransactionId: uuid('source_transaction_id').notNull(),
  amount: decimal('amount', { precision: 19, scale: 4 }).notNull(),
  sortOrder: integer('sort_order').default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  depositIdx: index('idx_dl_deposit').on(table.depositId),
  sourceIdx: index('idx_dl_source').on(table.sourceTransactionId),
}));
