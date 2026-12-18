// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Simple Mode (U-343 simple-mode-v1, U-344 simple-mode-policy-v1).
 *
 * The engine classifies every write it serves by the kind of record it makes
 * or changes (`SimpleModeKind`, or none). Which kinds a Simple Mode company's
 * restricted users may not touch, which callers are exempt, whether existing
 * records stay editable and which reports stay open is the host's policy
 * (MyBooks Online and ClientLedger differ), registered at startup.
 */

/** The kinds of record Simple Mode can hide. Money in / money out (expense, check, deposit, transfer) is never one. */
export const SIMPLE_MODE_KINDS = [
  'invoice',
  'estimate',
  'credit_memo',
  'customer_payment',
  'customer_refund',
  'customer_statement',
  'finance_charge',
  'bad_debt_recovery',
  'cash_sale',
  'daily_sales',
  /** A deposit of payments held in Payments Clearing (Bank Deposit), not a plain deposit. */
  'bank_deposit',
  'item',
  'inventory_adjustment',
  'bill',
  'bill_capture',
  'bill_payment',
  'vendor_credit',
  'sales_tax_payment',
  'journal_entry',
  'journal_template',
  'recurring',
  'batch_entry',
  'bulk_import',
  'payroll_import',
  'budget',
  /** Matching a bank feed line to an entry already in the books (D12). */
  'bank_match',
] as const;

export type SimpleModeKind = typeof SIMPLE_MODE_KINDS[number];

/** Callers a policy may exempt. `api_key`: a plain API key (an AI connection is judged as its user). */
export const SIMPLE_MODE_EXEMPTIONS = ['super_admin', 'firm_staff', 'api_key', 'owner'] as const;

export type SimpleModeExemption = typeof SIMPLE_MODE_EXEMPTIONS[number];

export interface SimpleModePolicy {
  exempt: readonly SimpleModeExemption[];
  /** Kinds a restricted caller may not create (and, with edits 'block', not change). */
  blocked: readonly SimpleModeKind[];
  /** 'block': existing records of a blocked kind are read-only too; 'allow': only new ones are refused. */
  edits: 'block' | 'allow';
  /** Report slugs (`/api/v1/reports/<slug>`) a restricted caller may run; null: reports are not limited. */
  reports: readonly string[] | null;
}

/** The engine default: nothing is refused, so a deployment that never registers a policy behaves as before. */
export const SIMPLE_MODE_DEFAULT_POLICY: SimpleModePolicy = {
  exempt: ['super_admin'],
  blocked: [],
  edits: 'allow',
  reports: null,
};

/**
 * MyBooks Online (MODULE.md D5, D9, D10, D12; owner 2026-12-14): every hidden
 * kind blocked, existing records read-only, firm staff of the company's firm,
 * super admins and plain API keys exempt.
 */
export const MYBOOKS_SIMPLE_MODE_POLICY: SimpleModePolicy = {
  exempt: ['firm_staff', 'super_admin', 'api_key'],
  blocked: SIMPLE_MODE_KINDS,
  edits: 'block',
  reports: [
    'profit-loss',
    'expense-by-category',
    'revenue-by-category',
    'check-register',
    'general-ledger',
    // Reconciliation stays, and its screens link to these two.
    'bank-reconciliation-summary',
    'reconciliation-detail',
    'balance-sheet',
    'trial-balance',
  ],
};

/** The 403 code a restricted caller gets. */
export const SIMPLE_MODE_RESTRICTED = 'SIMPLE_MODE_RESTRICTED';
