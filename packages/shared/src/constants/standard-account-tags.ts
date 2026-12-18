// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { AccountType } from '../types/accounts.js';

// Standard account tags (accounts.standard_tag, migration 0303).
//
// A Global rule written at one client names that client's accounts. At
// another client the rule finds the account to use by, in order: the
// firm's mapping for that client, the account's system tag (Accounts
// Receivable, Cash, ... — the accounts the app itself relies on), then
// this standard tag: an everyday account the starter charts share, such
// as Utilities or Office Supplies.
//
// The tag is set when a chart is created from a template, by account type
// and name (`standardTagFor`), so it reaches built-in and admin-edited
// templates alike. It is not a system tag: nothing else in the app reads
// it, a tagged account can be renamed, edited or deleted like any other,
// and changing the account's type clears it. Charts created before the
// tag existed have none (no backfill); those clients rely on mappings.

interface StandardTagDef {
  accountType: AccountType;
  /** Template account names that carry the tag (compared by `normalizeAccountName`). */
  names: readonly string[];
}

export const STANDARD_ACCOUNT_TAGS = {
  prepaid_expenses: { accountType: 'asset', names: ['Prepaid Expenses'] },
  vehicles: { accountType: 'asset', names: ['Vehicles'] },
  credit_cards_payable: { accountType: 'liability', names: ['Credit Cards Payable'] },
  loans_payable: { accountType: 'liability', names: ['Loans Payable'] },
  line_of_credit: { accountType: 'liability', names: ['Line of Credit'] },
  notes_payable: { accountType: 'liability', names: ['Notes Payable'] },
  payroll_liabilities: { accountType: 'liability', names: ['Payroll Liabilities'] },
  owner_contributions: { accountType: 'equity', names: ['Owner Contribution'] },
  owner_draws: { accountType: 'equity', names: ['Owner Withdraw'] },
  interest_income: { accountType: 'other_revenue', names: ['Interest Income'] },
  advertising: { accountType: 'expense', names: ['Advertising'] },
  business_insurance: { accountType: 'expense', names: ['Business Insurance'] },
  health_insurance: { accountType: 'expense', names: ['Health Insurance'] },
  workers_compensation: { accountType: 'expense', names: ['Workers Compensation Insurance'] },
  office_supplies: { accountType: 'expense', names: ['Office Supplies'] },
  utilities: { accountType: 'expense', names: ['Utilities'] },
  telephone_internet: { accountType: 'expense', names: ['Communications/Telephone/Internet'] },
  software: { accountType: 'expense', names: ['Software'] },
  online_services: { accountType: 'expense', names: ['Online Services'] },
  hardware_equipment: { accountType: 'expense', names: ['Hardware & Equipment'] },
  dues_subscriptions: { accountType: 'expense', names: ['Dues & Subscriptions'] },
  bank_service_charges: { accountType: 'expense', names: ['Bank Service Charges', 'Bank Fees', 'Bank Charges & Fees'] },
  merchant_fees: { accountType: 'expense', names: ['Transaction & Processing Fees'] },
  legal_fees: { accountType: 'expense', names: ['Legal Fees'] },
  accounting_fees: { accountType: 'expense', names: ['Accounting'] },
  tax_preparation: { accountType: 'expense', names: ['Tax Preparation', 'Tax Preparation Fees'] },
  professional_services: { accountType: 'expense', names: ['Professional Services'] },
  contractors: { accountType: 'expense', names: ['Contractors'] },
  rent_lease: { accountType: 'expense', names: ['Rent or Lease'] },
  repairs_maintenance: { accountType: 'expense', names: ['Repairs & Maintenance'] },
  meals_entertainment: { accountType: 'expense', names: ['Meals & Entertainment'] },
  travel: { accountType: 'expense', names: ['Travel'] },
  travel_meals: { accountType: 'expense', names: ['Meals, Travel'] },
  airfare: { accountType: 'expense', names: ['Airfare & Transportation'] },
  lodging: { accountType: 'expense', names: ['Hotel & Lodging'] },
  taxi_parking: { accountType: 'expense', names: ['Taxi & Parking'] },
  vehicle_fuel: { accountType: 'expense', names: ['Gas/Oil'] },
  postage: { accountType: 'expense', names: ['Postage'] },
  taxes_licenses: { accountType: 'expense', names: ['Taxes & Licenses'] },
  payroll_taxes: { accountType: 'expense', names: ['Payroll Taxes'] },
  employee_benefits: { accountType: 'expense', names: ['Employee Benefits'] },
  interest_mortgage: { accountType: 'expense', names: ['Interest - Mortgage'] },
  interest_other: { accountType: 'expense', names: ['Interest - Other'] },
  depreciation: { accountType: 'expense', names: ['Depreciation Expense'] },
  donations: { accountType: 'expense', names: ['Donations'] },
  gifts: { accountType: 'expense', names: ['Gifts'] },
} as const satisfies Record<string, StandardTagDef>;

export type StandardAccountTag = keyof typeof STANDARD_ACCOUNT_TAGS;

/** Lower case, "&" read as "and", punctuation and repeated spaces dropped. */
export function normalizeAccountName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const BY_TYPE_AND_NAME = new Map<string, StandardAccountTag>();
for (const [tag, def] of Object.entries(STANDARD_ACCOUNT_TAGS) as [StandardAccountTag, StandardTagDef][]) {
  for (const n of def.names) BY_TYPE_AND_NAME.set(`${def.accountType}|${normalizeAccountName(n)}`, tag);
}

/** The standard tag a template account of this type and name carries, or null. */
export function standardTagFor(accountType: string, name: string): StandardAccountTag | null {
  return BY_TYPE_AND_NAME.get(`${accountType}|${normalizeAccountName(name)}`) ?? null;
}

/**
 * Standard tags for the rows of a template, in order: null for a system
 * account (it already has a system tag) and for a row whose tag an earlier
 * row of the same template already took, so a chart never has two
 * accounts with one standard tag.
 */
export function standardTagsForTemplate(
  rows: readonly { accountType: string; name: string; systemTag: string | null }[],
): (StandardAccountTag | null)[] {
  const used = new Set<StandardAccountTag>();
  return rows.map((r) => {
    if (r.systemTag) return null;
    const tag = standardTagFor(r.accountType, r.name);
    if (!tag || used.has(tag)) return null;
    used.add(tag);
    return tag;
  });
}
