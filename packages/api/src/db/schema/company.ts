// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, varchar, text, integer, decimal, boolean, timestamp, jsonb, date, bigint } from 'drizzle-orm/pg-core';
import type { IntakeSettings } from '@kis-books/shared';

export const companies = pgTable('companies', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  businessName: varchar('business_name', { length: 255 }).notNull(),
  legalName: varchar('legal_name', { length: 255 }),
  ein: varchar('ein', { length: 20 }),
  addressLine1: varchar('address_line1', { length: 255 }),
  addressLine2: varchar('address_line2', { length: 255 }),
  city: varchar('city', { length: 100 }),
  state: varchar('state', { length: 50 }),
  zip: varchar('zip', { length: 20 }),
  country: varchar('country', { length: 3 }).default('US'),
  phone: varchar('phone', { length: 30 }),
  email: varchar('email', { length: 255 }),
  website: varchar('website', { length: 255 }),
  logoUrl: varchar('logo_url', { length: 500 }),
  industry: varchar('industry', { length: 100 }),
  entityType: varchar('entity_type', { length: 50 }).notNull().default('sole_prop'),
  fiscalYearStartMonth: integer('fiscal_year_start_month').default(1),
  accountingMethod: varchar('accounting_method', { length: 10 }).default('accrual'),
  defaultPaymentTerms: varchar('default_payment_terms', { length: 50 }).default('net_30'),
  invoicePrefix: varchar('invoice_prefix', { length: 20 }).default('INV-'),
  invoiceNextNumber: integer('invoice_next_number').default(1001),
  // A fraction with at most 6 places (U-148, migration 0252: numeric with a scale CHECK).
  defaultSalesTaxRate: decimal('default_sales_tax_rate').default('0'),
  currency: varchar('currency', { length: 3 }).default('USD'),
  dateFormat: varchar('date_format', { length: 20 }).default('MM/DD/YYYY'),
  categoryFilterMode: varchar('category_filter_mode', { length: 10 }).default('by_type'),
  defaultLineEntryMode: varchar('default_line_entry_mode', { length: 20 }).default('category'),
  // Default account for early-payment discounts taken in Pay Bills (U-101,
  // bill-discounts-v1; migration 0238). NULL = none: a discount then needs
  // discountAccountId on the request.
  billDiscountAccountId: uuid('bill_discount_account_id'),
  // Income account billable-cost markups post to (U-128, billable-costs-v1;
  // migration 0245). NULL = none: a markup then is 400 MARKUP_ACCOUNT_REQUIRED.
  billableMarkupAccountId: uuid('billable_markup_account_id'),
  // Bounced payments (U-132, payment-bounce-v1; migration 0247): the expense
  // account of the bank's fee, the income account of the fee charged to the
  // client, and that fee (NULL until the owner sets it).
  nsfBankFeeAccountId: uuid('nsf_bank_fee_account_id'),
  nsfFeeIncomeAccountId: uuid('nsf_fee_income_account_id'),
  nsfCustomerFee: decimal('nsf_customer_fee', { precision: 19, scale: 4 }),
  // Receive Payment (U-133 / U-134, migration 0248): the write-off account,
  // the shortfall at or under which a write-off is suggested (1.00 for new
  // and existing companies, Q-P21h; NULL = never), the sales discount account.
  writeOffAccountId: uuid('write_off_account_id'),
  writeOffThreshold: decimal('write_off_threshold', { precision: 19, scale: 4 }).default('1.0000'),
  salesDiscountAccountId: uuid('sales_discount_account_id'),
  // Finance charges (U-141, migration 0251): annual rate (percent; null = off),
  // minimum charge, grace days, compounding, income account, print later.
  financeChargeAnnualRate: decimal('finance_charge_annual_rate', { precision: 7, scale: 4 }),
  financeChargeMinimum: decimal('finance_charge_minimum', { precision: 19, scale: 4 }).notNull().default('0'),
  financeChargeGraceDays: integer('finance_charge_grace_days').notNull().default(0),
  financeChargeOnFinanceCharges: boolean('finance_charge_on_finance_charges').notNull().default(false),
  financeChargeIncomeAccountId: uuid('finance_charge_income_account_id'),
  financeChargePrintLater: boolean('finance_charge_print_later').notNull().default(true),
  // Sales tax (U-147 / U-25, migration 0252): the default sales tax item or
  // group; tax on (NULL = on); the liability basis; SSUTA discount and
  // bad-debt rules (default off, Q-SPF6; ClientLedger turns it on for new companies).
  defaultSalesTaxId: uuid('default_sales_tax_id'),
  salesTaxEnabled: boolean('sales_tax_enabled'),
  salesTaxBasis: varchar('sales_tax_basis', { length: 10 }).notNull().default('accrual'),
  salesTaxSsuta: boolean('sales_tax_ssuta').notNull().default(false),
  // Inventory (U-25 inventory half, migration 0258): NULL = off.
  inventoryEnabled: boolean('inventory_enabled'),
  // Inventory freeze date (U-311, migration 0299): stock movements dated on
  // or before it are fixed (409 INVENTORY_FROZEN_BEFORE). Set by the commit
  // of a QuickBooks Desktop SDK package to its last date; NULL = none.
  inventoryFrozenThrough: date('inventory_frozen_through'),
  // Simple Mode (U-343, simple-mode-v1; migration 0309): money in / money out
  // only for the company's business users. Turning it on sets cash basis;
  // whom it restricts is the host's policy (U-344).
  simpleMode: boolean('simple_mode').notNull().default(false),
  // Prefix and next number per document type other than invoices (U-111,
  // migration 0240): {cash_sale|credit_memo|statement: {prefix, next}}.
  documentNumbers: jsonb('document_numbers').$type<Record<string, { prefix?: string; next?: number }>>().notNull().default({}),
  checkSettings: jsonb('check_settings').default('{"format":"voucher","bankName":"","bankAddress":"","routingNumber":"","accountNumber":"","fractionalRouting":"","printOnBlankStock":false,"printCompanyInfo":true,"printSignatureLine":true,"alignmentOffsetX":0,"alignmentOffsetY":0,"nextCheckNumber":1001,"defaultBankAccountId":null}'),
  smtpHost: varchar('smtp_host', { length: 255 }),
  smtpPort: integer('smtp_port').default(587),
  smtpUser: varchar('smtp_user', { length: 255 }),
  smtpPass: varchar('smtp_pass', { length: 500 }),
  smtpFrom: varchar('smtp_from', { length: 255 }),
  smtpFromName: varchar('smtp_from_name', { length: 255 }),
  lockDate: date('lock_date'),
  // Closing-date provenance (TB module, ADR-TB-04 / rule TB5): lock_date
  // doubles as the TB closing date; these record who set it and when.
  lockDateSetBy: uuid('lock_date_set_by'),
  lockDateSetAt: timestamp('lock_date_set_at', { withTimezone: true }),
  // Closing-date password (U-15): bcrypt hash, NULL = none set. Never sent
  // to clients, logged, audited or exported; see closing-password.service.
  closingPasswordHash: varchar('closing_password_hash', { length: 255 }),
  setupComplete: boolean('setup_complete').default(false),
  mcpEnabled: boolean('mcp_enabled').default(false),
  // Per-company chat opt-in (tier 2 of two-tier consent — see
  // AI_CHAT_SUPPORT_PLAN.md §8.1). System enables on ai_config,
  // company opts in here. Both must be true for the chat panel
  // to appear.
  chatSupportEnabled: boolean('chat_support_enabled').default(false),
  // Per-company AI consent (tier 2 of the AI PII addendum). Same
  // pattern as chatSupportEnabled but covers the core AI tasks
  // (categorization, receipt OCR, statement parsing, document
  // classification). aiDisclosureVersion points at the
  // ai_config.disclosure_version that was in effect when the owner
  // accepted — if the admin later changes a setting that loosens
  // data handling, ai_config.disclosure_version increments and the
  // company is paused until re-acceptance.
  aiEnabled: boolean('ai_enabled').notNull().default(false),
  aiEnabledTasks: jsonb('ai_enabled_tasks').notNull().default(
    // U-92d (0234): the two document reading switches, off.
    '{"categorization":false,"receipt_ocr":false,"statement_parsing":false,"document_classification":false,"document_text_cloud":false,"document_images_cloud":false}'
  ),
  aiDisclosureAcceptedAt: timestamp('ai_disclosure_accepted_at', { withTimezone: true }),
  aiDisclosureAcceptedBy: uuid('ai_disclosure_accepted_by'),
  aiDisclosureVersion: integer('ai_disclosure_version'),
  // Remote backup configuration
  remoteBackupEnabled: boolean('remote_backup_enabled').default(false),
  remoteBackupDestination: varchar('remote_backup_destination', { length: 30 }),
  remoteBackupConfig: jsonb('remote_backup_config'),
  remoteBackupSchedule: varchar('remote_backup_schedule', { length: 20 }),
  remoteBackupPassphraseHash: varchar('remote_backup_passphrase_hash', { length: 255 }),
  remoteBackupLastAt: timestamp('remote_backup_last_at', { withTimezone: true }),
  remoteBackupLastStatus: varchar('remote_backup_last_status', { length: 20 }),
  remoteBackupLastSize: bigint('remote_backup_last_size', { mode: 'number' }),
  // Stripe online payments (per-company keys)
  stripeSecretKeyEncrypted: text('stripe_secret_key_encrypted'),
  stripePublishableKey: varchar('stripe_publishable_key', { length: 255 }),
  stripeWebhookSecretEncrypted: text('stripe_webhook_secret_encrypted'),
  onlinePaymentsEnabled: boolean('online_payments_enabled').default(false),
  // Intake folders of the company (U-93, intake-settings-v1; migration 0232).
  // Read and written only by intake-settings.service: paths never leave
  // through the company row, its audit images or MCP.
  intakeSettings: jsonb('intake_settings').$type<IntakeSettings>().notNull().default({ version: 1, folders: [], updatedAt: null }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});
