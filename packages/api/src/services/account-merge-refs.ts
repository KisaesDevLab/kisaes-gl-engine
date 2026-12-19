// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Every place an account id is stored, and what an account merge
// (account-merge-v1, U-31) does with it. This one list drives the merge
// (account-merge.service.ts) and the schema-walk test
// (account-merge.schema-walk.test.ts), which fails when the migrated database
// has a column that names an account and is not listed here, when an entry
// names a column that no longer exists, or when a re-pointed column sits in a
// unique index without a clash rule. Add a row here with any new column that
// holds an account id.
//
// Actions:
//   repoint        UPDATE col = target WHERE col = source.
//   repoint_unique The column is part of a unique key: a source row whose key
//                  the target already has is deleted (the target's row wins),
//                  the rest are re-pointed. `key` lists the key's other columns.
//   combine        Budgets: amounts of a cell both accounts have are added
//                  (SQL decimal), then the rest are re-pointed.
//   refuse         Any source row refuses the merge (409), nothing changed.
//   json           A JSON value that holds account ids as strings: every
//                  occurrence of the source id is replaced by the target id.
//   json_key       A JSON object keyed by account id: the source key is renamed
//                  to the target, or dropped when the target already has one.
//   check_settings companies.check_settings: nextCheckNumbers (keyed by account)
//                  keeps the higher of the two numbers, layouts (keyed by
//                  account) keeps the target's entry, defaultBankAccountId is
//                  replaced (account-merge.service.ts, mergeCheckSettings).
//   fs_layout      A client statement layout: each account ref to the source
//                  becomes the target, or is dropped when the layout already
//                  places the target (a node left with no ref keeps the
//                  source's, which is empty after the merge).
//   report_refs    Saved reports: repointDefinitionRefs (versioned, audited).
//   leave          History or a hashed record, left as written (reason given).
//   not_account    The name says account but the id is not a ledger account.

export type RefScope =
  /** WHERE tenant_id = the tenant. */
  | 'tenant'
  /** No tenant_id: through budgets.tenant_id. */
  | 'budget'
  /** No tenant_id: through companies.tenant_id. */
  | 'company'
  /** No tenant_id: through report_packs.tenant_id. */
  | 'pack'
  /**
   * Tenant-less firm-wide rules (conditional_rules scope global_firm): they hold the account ids of the client they
   * were written on and are shared with the firm's other clients, so a merge never rewrites them (refuse only).
   */
  | 'global';

export type RefAction =
  | 'repoint' | 'repoint_unique' | 'combine' | 'refuse' | 'json' | 'json_key' | 'check_settings' | 'fs_layout'
  | 'report_refs' | 'leave' | 'not_account';

export interface AccountRef {
  table: string;
  column: string;
  action: RefAction;
  scope?: RefScope;
  /** Extra condition (raw SQL over the table's own columns), e.g. a polymorphic type. */
  where?: string;
  /** repoint_unique: the unique key's other columns, compared with IS NOT DISTINCT FROM. */
  key?: string[];
  /** repoint_unique: child rows deleted with a dropped row (ON DELETE CASCADE), counted in `dropped`. */
  cascades?: Array<{ table: string; column: string }>;
  /** The row belongs to a dated transaction: this column holds its id, for the closing-date guard. */
  txnColumn?: string;
  /** The column is text holding JSON (json action only). */
  textJson?: boolean;
  /** refuse: the id is matched inside the JSON text instead of by equality. */
  inJson?: boolean;
  /** refuse: the 409 code (default ACCOUNT_MERGE_RECONCILED). */
  code?: string;
  /** leave / not_account / refuse: why. */
  reason?: string;
}

const R = (table: string, column: string, more: Partial<AccountRef> = {}): AccountRef =>
  ({ table, column, action: 'repoint', scope: 'tenant', ...more });

export const ACCOUNT_REFS: readonly AccountRef[] = [
  // ── Postings and transaction-owned rows (closing-date guard) ──────
  R('journal_lines', 'account_id', { txnColumn: 'transaction_id' }),
  R('payment_applications', 'write_off_account_id', { txnColumn: 'payment_id' }),
  R('payment_applications', 'discount_account_id', { txnColumn: 'payment_id' }),
  R('sales_tax_payment_lines', 'account_id', { txnColumn: 'transaction_id' }),
  R('billable_cost_links', 'markup_account_id', { txnColumn: 'invoice_id' }),

  // ── Chart, settings and defaults ──────────────────────────────────
  R('accounts', 'parent_id'),
  // An account merged into the source earlier now names the account the source is merged into (U-356).
  R('accounts', 'merged_into_id'),
  R('companies', 'bill_discount_account_id'),
  R('companies', 'billable_markup_account_id'),
  R('companies', 'finance_charge_income_account_id'),
  R('companies', 'nsf_bank_fee_account_id'),
  R('companies', 'nsf_fee_income_account_id'),
  R('companies', 'sales_discount_account_id'),
  R('companies', 'write_off_account_id'),
  { table: 'companies', column: 'check_settings', action: 'check_settings', scope: 'tenant' },
  R('contacts', 'default_expense_account_id'),
  R('items', 'income_account_id'),
  R('items', 'expense_account_id'),
  R('items', 'asset_account_id'),
  R('items', 'cogs_account_id'),
  R('portal_settings_per_company', 'bill_pay_bank_account_id', { scope: 'company' }),
  R('payroll_account_mapping', 'account_id'),
  R('payroll_description_account_map', 'account_id'),
  R('accrual_schedules', 'balance_account_id'),
  R('accrual_schedules', 'recognition_account_id'),
  R('attachments', 'attachable_id', { where: `attachable_type = 'account'` }),
  R('import_external_ids', 'entity_id', { where: `entity_kind = 'account'` }),

  // ── Templates ─────────────────────────────────────────────────────
  R('je_template_lines', 'account_id'),
  R('template_transactions', 'account_id'),
  R('template_transactions', 'to_account_id'),
  R('template_transactions', 'cash_back_account_id'),
  R('template_transaction_lines', 'account_id'),
  R('daily_sales_template_lines', 'account_id'),
  { table: 'document_drafts', column: 'fields', action: 'json', scope: 'tenant' },
  { table: 'document_drafts', column: 'lines', action: 'json', scope: 'tenant' },

  // ── Banking (the source's own register is refused below) ──────────
  R('bank_feed_items', 'suggested_account_id'),
  R('bank_feed_items', 'assigned_account_id'),
  { table: 'bank_feed_items', column: 'splits_config', action: 'json', scope: 'tenant' },
  // Undo of an accept puts prior_state back: it names the merged account's survivor too.
  { table: 'bank_feed_accept_group_items', column: 'prior_state', action: 'json', scope: 'tenant' },
  R('bank_rules', 'bank_account_id'),
  R('bank_rules', 'assign_account_id'),
  { table: 'conditional_rules', column: 'actions', action: 'json', scope: 'tenant' },
  { table: 'conditional_rules', column: 'conditions', action: 'json', scope: 'tenant' },
  { table: 'conditional_rules', column: 'actions', action: 'refuse', scope: 'global', inJson: true, code: 'ACCOUNT_MERGE_FIRM_RULE', reason: 'firm-wide rules' },
  { table: 'conditional_rules', column: 'conditions', action: 'refuse', scope: 'global', inJson: true, code: 'ACCOUNT_MERGE_FIRM_RULE', reason: 'firm-wide rules' },
  R('reconciliations', 'service_charge_account_id'),
  R('reconciliations', 'interest_account_id'),
  R('spoiled_check_numbers', 'bank_account_id'),
  R('categorization_history', 'account_id'),
  R('client_category_suggestions', 'suggested_account_id'),
  R('client_category_suggestions', 'resolved_account_id'),
  R('transaction_classification_state', 'suggested_account_id'),
  { table: 'rule_suggestion_dismissals', column: 'account_id', action: 'repoint_unique', scope: 'tenant', key: ['payee_pattern'] },
  { table: 'statement_gap_dismissals', column: 'account_id', action: 'repoint_unique', scope: 'tenant', key: ['month'] },
  R('tenant_firm_account_mappings', 'account_id'),

  // ── Refused: the source is a reconciled, imported or connected register ──
  { table: 'reconciliations', column: 'account_id', action: 'refuse', scope: 'tenant', reason: 'reconciliations' },
  { table: 'bank_connections', column: 'account_id', action: 'refuse', scope: 'tenant', reason: 'bank connection' },
  { table: 'bank_import_batches', column: 'account_id', action: 'refuse', scope: 'tenant', reason: 'bank file imports' },
  { table: 'bank_statements', column: 'account_id', action: 'refuse', scope: 'tenant', reason: 'bank statements' },
  { table: 'plaid_account_mappings', column: 'mapped_account_id', action: 'refuse', scope: 'tenant', reason: 'connected bank account' },

  // ── Budgets and reports ───────────────────────────────────────────
  { table: 'budget_lines', column: 'account_id', action: 'combine', scope: 'budget' },
  { table: 'budget_periods', column: 'account_id', action: 'combine', scope: 'budget' },
  { table: 'report_definitions', column: 'definition_json', action: 'report_refs', scope: 'tenant' },
  { table: 'report_pack_items', column: 'options_json', action: 'json', scope: 'pack' },
  { table: 'saved_report_filters', column: 'filters', action: 'json', scope: 'tenant', textJson: true },
  { table: 'vendor_1099_account_mappings', column: 'account_id', action: 'repoint_unique', scope: 'tenant', key: [] },

  // ── Trial balance, tax and statements (firm tools) ────────────────
  { table: 'account_tax_assignments', column: 'account_id', action: 'repoint_unique', scope: 'tenant', key: ['company_id', 'activity_unit_id'] },
  { table: 'tb_grouping_accounts', column: 'account_id', action: 'repoint_unique', scope: 'tenant', key: ['company_id'] },
  { table: 'fs_cash_flow_overrides', column: 'account_id', action: 'repoint_unique', scope: 'tenant', key: ['company_id', 'grouping_id'] },
  { table: 'tax_est_account_treatments', column: 'account_id', action: 'repoint_unique', scope: 'tenant', key: ['company_id'],
    cascades: [{ table: 'tax_est_account_treatment_splits', column: 'treatment_id' }] },
  R('tax_est_adjustments', 'account_id'),
  R('tb_notes', 'account_id'),
  R('tb_tickmark_applications', 'account_id'),
  R('tb_tax_entry_lines', 'account_id'),
  R('tb_row_attachments', 'account_id'),
  { table: 'company_tax_profiles', column: 'equity_roles', action: 'json_key', scope: 'tenant' },
  { table: 'fs_company_layouts', column: 'layout_json', action: 'fs_layout', scope: 'tenant' },

  // ── Left as written ───────────────────────────────────────────────
  { table: 'tenant_firm_account_mappings', column: 'source_account_id', action: 'leave', reason: 'other clients\' rows keyed by this account for a firm-wide rule; the account still exists, and a firm-wide rule naming it refuses the merge (ACCOUNT_MERGE_FIRM_RULE), so no other tenant is written' },
  { table: 'audit_log', column: 'entity_id', action: 'leave', reason: 'history: past audit rows keep the id they were written with' },
  { table: 'import_batches', column: 'prior_values', action: 'leave', reason: 'an import batch\'s undo snapshot (accounts[<id>].parentId, counters.checks[<id>]): undo finds what the batch created through import_batch_id, and a kept account holding lines from outside the batch blocks the undo (used_by_other_transaction) instead of being deleted' },
  { table: 'idempotency_keys', column: 'entity_id', action: 'leave', reason: 'history: a past request\'s primary record (entity_type account for an account create or merge); its replay reads the record it made, merged or not' },
  { table: 'mcp_actions', column: 'account_ids', action: 'leave', reason: 'an MCP proposal is hashed (payload_sha256); rewriting it breaks its check. An accepted old proposal that posts to the merged source is refused (409 ACCOUNT_MERGED, account-merge-guard-v1)' },
  { table: 'mcp_actions', column: 'payload', action: 'leave', reason: 'the MCP proposal itself, hashed (payload_sha256) like account_ids above' },
  { table: 'plaid_account_mappings', column: 'plaid_account_id', action: 'not_account', reason: 'a plaid_accounts row id, not a ledger account' },
];

/** The entries a merge acts on (not leave / not_account), in list order. */
export function activeRefs(): AccountRef[] {
  return ACCOUNT_REFS.filter((r) => r.action !== 'leave' && r.action !== 'not_account');
}
