// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, varchar, text, decimal, boolean, date, timestamp, integer, index, jsonb } from 'drizzle-orm/pg-core';

export const contacts = pgTable('contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id'),
  contactType: varchar('contact_type', { length: 20 }).notNull(), // customer | vendor | both
  displayName: varchar('display_name', { length: 255 }).notNull(),
  companyName: varchar('company_name', { length: 255 }),
  firstName: varchar('first_name', { length: 100 }),
  lastName: varchar('last_name', { length: 100 }),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 30 }),
  // Billing address
  billingLine1: varchar('billing_line1', { length: 255 }),
  billingLine2: varchar('billing_line2', { length: 255 }),
  billingCity: varchar('billing_city', { length: 100 }),
  billingState: varchar('billing_state', { length: 50 }),
  billingZip: varchar('billing_zip', { length: 20 }),
  billingCountry: varchar('billing_country', { length: 3 }).default('US'),
  // Shipping address
  shippingLine1: varchar('shipping_line1', { length: 255 }),
  shippingLine2: varchar('shipping_line2', { length: 255 }),
  shippingCity: varchar('shipping_city', { length: 100 }),
  shippingState: varchar('shipping_state', { length: 50 }),
  shippingZip: varchar('shipping_zip', { length: 20 }),
  shippingCountry: varchar('shipping_country', { length: 3 }).default('US'),
  // Customer-specific
  defaultPaymentTerms: varchar('default_payment_terms', { length: 50 }),
  defaultTermsDays: integer('default_terms_days'),
  // Vendor custom-terms discount (U-86, migration 0230).
  defaultDiscountPercent: decimal('default_discount_percent', { precision: 7, scale: 4 }),
  defaultDiscountDays: integer('default_discount_days'),
  // The client's price level (U-40, price-levels-v1, migration 0243).
  priceLevelId: uuid('price_level_id'),
  // Custom field values (custom-fields-v1, migration 0305): keyed by custom_fields.id;
  // numbers and dates as strings, yes/no as booleans. NULL = none.
  customValues: jsonb('custom_values').$type<Record<string, string | boolean>>(),
  // Suggested markup on the client's billable costs, a percent (10 = 10 %),
  // 0 to 1000 (U-128, migration 0245). A suggestion the client sends back.
  defaultMarkupPercent: decimal('default_markup_percent', { precision: 9, scale: 4 }),
  // The invoice layout the client's new invoices start on (U-130, migration
  // 0246); NULL = the company default. No FK.
  defaultInvoiceLayoutId: uuid('default_invoice_layout_id'),
  openingBalance: decimal('opening_balance', { precision: 19, scale: 4 }).default('0'),
  openingBalanceDate: date('opening_balance_date'),
  // Vendor-specific
  defaultExpenseAccountId: uuid('default_expense_account_id'),
  taxId: varchar('tax_id', { length: 30 }),
  // Sales tax defaults (U-147, migration 0252): the client's sales tax item or group, and its tax code.
  defaultSalesTaxId: uuid('default_sales_tax_id'),
  taxCodeId: uuid('tax_code_id'),
  is1099Eligible: boolean('is_1099_eligible').default(false),
  // Migration 0177 — the account number THIS VENDOR assigned to us (utility
  // account, customer no.). Free text: dashes, letters and leading zeros are
  // normal. Seeds the memo line of checks written to the vendor.
  vendorAccountNumber: varchar('vendor_account_number', { length: 50 }),
  // ADR 0XY: default tag for transactions that reference this contact.
  // Per §2.1 this source is consulted ONLY when contact_type is
  // 'vendor' or 'both'. Customer-only contacts ignore the column.
  defaultTagId: uuid('default_tag_id'),
  // Migration 0175 — the vendor's last Detailed/Single choice on the Bill
  // Capture review screen ('detailed' | 'single' | null = not yet chosen).
  billLinesMode: varchar('bill_lines_mode', { length: 10 }).$type<'detailed' | 'single'>(),
  // Shared
  notes: text('notes'),
  isActive: boolean('is_active').default(true),
  // U-261 (migration 0282): the Bulk Import batch that created this contact.
  importBatchId: uuid('import_batch_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  tenantIdx: index('idx_contacts_tenant').on(table.tenantId),
  typeIdx: index('idx_contacts_type').on(table.tenantId, table.contactType),
  nameIdx: index('idx_contacts_name').on(table.tenantId, table.displayName),
  defaultTagIdx: index('idx_contacts_default_tag_id').on(table.defaultTagId),
}));
