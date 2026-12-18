// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

export type ContactType = 'customer' | 'vendor' | 'both';

export interface Contact {
  id: string;
  tenantId: string;
  contactType: ContactType;
  displayName: string;
  companyName: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  billingLine1: string | null;
  billingLine2: string | null;
  billingCity: string | null;
  billingState: string | null;
  billingZip: string | null;
  billingCountry: string;
  shippingLine1: string | null;
  shippingLine2: string | null;
  shippingCity: string | null;
  shippingState: string | null;
  shippingZip: string | null;
  shippingCountry: string;
  defaultPaymentTerms: string | null;
  defaultTermsDays?: number | null;
  defaultDiscountPercent?: string | null;
  defaultDiscountDays?: number | null;
  priceLevelId?: string | null;
  /** Custom field values keyed by field id (custom-fields-v1); null = none. */
  customValues?: Record<string, string | boolean> | null;
  // Suggested markup on billable costs, a percent (U-128).
  defaultMarkupPercent?: string | null;
  /** Invoice layout new invoices start on (U-130); null = the company default. */
  defaultInvoiceLayoutId?: string | null;
  /** U-147: the client's default sales tax item or group, and tax code. */
  defaultSalesTaxId?: string | null;
  taxCodeId?: string | null;
  openingBalance: string;
  openingBalanceDate: string | null;
  defaultExpenseAccountId: string | null;
  /**
   * Server-enriched on LIST responses only (joined from accounts): the
   * default expense category's name and number, for the Contacts table.
   * Absent on single-contact reads and on create/update results.
   */
  defaultExpenseAccountName?: string | null;
  defaultExpenseAccountNumber?: string | null;
  // ADR 0XY — vendor-scoped default tag.
  defaultTagId: string | null;
  taxId: string | null;
  /** Account number the vendor assigned to us; free text. Seeds check memos. */
  vendorAccountNumber: string | null;
  is1099Eligible: boolean;
  notes: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateContactInput {
  contactType: ContactType;
  displayName: string;
  companyName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  billingLine1?: string | null;
  billingLine2?: string | null;
  billingCity?: string | null;
  billingState?: string | null;
  billingZip?: string | null;
  billingCountry?: string;
  shippingLine1?: string | null;
  shippingLine2?: string | null;
  shippingCity?: string | null;
  shippingState?: string | null;
  shippingZip?: string | null;
  shippingCountry?: string;
  defaultPaymentTerms?: string | null;
  defaultTermsDays?: number | null;
  defaultDiscountPercent?: string | null;
  defaultDiscountDays?: number | null;
  priceLevelId?: string | null;
  // Suggested markup on billable costs, a percent (U-128).
  defaultMarkupPercent?: string | null;
  /** Invoice layout new invoices start on (U-130); null = the company default. */
  defaultInvoiceLayoutId?: string | null;
  /** U-147: the client's default sales tax item or group, and tax code. */
  defaultSalesTaxId?: string | null;
  taxCodeId?: string | null;
  openingBalance?: string;
  openingBalanceDate?: string | null;
  defaultExpenseAccountId?: string | null;
  defaultTagId?: string | null;
  taxId?: string | null;
  vendorAccountNumber?: string | null;
  is1099Eligible?: boolean;
  notes?: string | null;
  /** Custom fields (custom-fields-v1): values keyed by field id; a key sent sets or (null / "") clears it, keys left out keep theirs. */
  customValues?: Record<string, string | boolean | null>;
}

export interface UpdateContactInput {
  contactType?: ContactType;
  displayName?: string;
  companyName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  billingLine1?: string | null;
  billingLine2?: string | null;
  billingCity?: string | null;
  billingState?: string | null;
  billingZip?: string | null;
  billingCountry?: string;
  shippingLine1?: string | null;
  shippingLine2?: string | null;
  shippingCity?: string | null;
  shippingState?: string | null;
  shippingZip?: string | null;
  shippingCountry?: string;
  defaultPaymentTerms?: string | null;
  defaultTermsDays?: number | null;
  defaultDiscountPercent?: string | null;
  defaultDiscountDays?: number | null;
  priceLevelId?: string | null;
  // Suggested markup on billable costs, a percent (U-128).
  defaultMarkupPercent?: string | null;
  /** Invoice layout new invoices start on (U-130); null = the company default. */
  defaultInvoiceLayoutId?: string | null;
  /** U-147: the client's default sales tax item or group, and tax code. */
  defaultSalesTaxId?: string | null;
  taxCodeId?: string | null;
  defaultExpenseAccountId?: string | null;
  defaultTagId?: string | null;
  taxId?: string | null;
  vendorAccountNumber?: string | null;
  is1099Eligible?: boolean;
  notes?: string | null;
  isActive?: boolean;
  /** Custom fields (custom-fields-v1): values keyed by field id; a key sent sets or (null / "") clears it, keys left out keep theirs. */
  customValues?: Record<string, string | boolean | null>;
}

export type ContactSortKey = 'name' | 'type' | 'email' | 'phone' | 'status';

export interface ContactFilters {
  contactType?: ContactType;
  isActive?: boolean;
  search?: string;
  sortBy?: ContactSortKey;
  sortDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}
