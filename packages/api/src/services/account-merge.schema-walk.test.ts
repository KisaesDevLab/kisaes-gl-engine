// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Schema walk for the account merge (account-merge-v1, U-31). Reads the
// migrated test database (not the Drizzle schema: some foreign keys and
// unique indexes exist only in migrations) and fails when:
//   - a column that may hold an account id is not classified in ACCOUNT_REFS
//     (or, for JSON columns, in JSON_WITHOUT_ACCOUNT_IDS below): a foreign key
//     to accounts, a uuid / uuid[] column whose name says account, a
//     polymorphic uuid X_id with a sibling X_type / X_kind column, a uuid
//     column of accounts itself (other than its key, scope and provenance),
//     any json / jsonb column, or a text / varchar column whose name suggests
//     JSON (TEXT_JSON_NAME);
//   - an ACCOUNT_REFS entry names a table or column that does not exist, or a
//     scope column the table lacks;
//   - a re-pointed column sits in a unique index without a clash rule.
// A new column that holds account ids needs a row in account-merge-refs.ts.

import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { ACCOUNT_REFS } from './account-merge-refs.js';

/**
 * JSON columns (and JSON-named text columns, and polymorphic ids) checked to
 * hold no account id a merge must follow (history, logs, snapshots, settings
 * of another kind). Moving a column out of this list means adding it to
 * ACCOUNT_REFS.
 */
const JSON_WITHOUT_ACCOUNT_IDS: Record<string, string[]> = {
  // History, logs and stored results: they keep what was true when written.
  audit_log: ['after_data', 'before_data'],
  ai_jobs: ['input_data', 'output_data'],
  bank_feed_accept_groups: ['result'],
  bank_import_batches: ['csv_mapping', 'replaced_items', 'result'],
  bank_statement_lines: ['score_breakdown'],
  batch_save_requests: ['response_body'],
  bill_captures: ['extraction'],
  chat_messages: ['entity_context'],
  conditional_rule_audit: ['actions_applied'],
  customer_statements: ['snapshot'],
  extracted_records: ['payload'],
  extraction_review_queue: ['correction'],
  findings: ['payload'],
  idempotency_keys: ['response_body'],
  import_batches: ['error', 'options', 'result', 'spot_check', 'tieout'],
  import_rows: ['data'],
  import_sessions: ['commit_result', 'options', 'parsed_rows', 'validation_errors'],
  integrity_runs: ['findings', 'summary'],
  mcp_actions: ['steps'],
  mcp_request_log: ['parameters'],
  payroll_import_errors: ['detail'],
  payroll_import_rows: ['mapped_data', 'raw_data', 'validation_messages'],
  payroll_import_sessions: ['column_map_snapshot', 'journal_entry_ids', 'metadata'],
  plaid_item_activity: ['details'],
  plaid_webhook_log: ['payload'],
  portal_receipts: ['extracted_line_items', 'extracted_raw'],
  report_instances: ['data_snapshot_jsonb', 'layout_snapshot_jsonb'],
  report_pack_runs: ['error_json'],
  sales_tax_mark_paid_runs: ['lines'],
  share_session_audit: ['detail'],
  storage_migrations: ['error_log'],
  stripe_webhook_log: ['payload'],
  tailscale_audit_log: ['details'],
  tax_est_sch_ai_snapshots: ['figures'],
  tax_param_ai_check_runs: ['counts', 'targets'],
  tax_param_ai_checks: ['details', 'found_value', 'stored_value_snapshot', 'usage'],
  tenant_archive_imports: ['fingerprint'],
  transaction_classification_state: ['match_candidates', 'reasoning_blob', 'vendor_enrichment'],
  fs_report_versions: ['front_matter_json', 'layout_json', 'letter_json', 'letterhead_json', 'model_json', 'settings_json', 'style_json'],
  // A dismissed review finding about the merged account; not carried to the kept one.
  check_suppressions: ['match_pattern'],
  // Settings, templates and values with no account ids (portable or other ids only).
  ai_config: ['extraction_options', 'fallback_chain', 'provider_test_history', 'router_features', 'task_options'],
  ai_prompt_templates: ['output_schema'],
  annual_1099_filings: ['details_json'],
  auth_settings: ['value'],
  backup_runs: ['destinations', 'verify'],
  check_params_overrides: ['params'],
  check_registry: ['default_params'],
  coa_templates: ['accounts'],
  companies: ['ai_enabled_tasks', 'document_numbers', 'intake_settings', 'remote_backup_config'],
  company_tax_profiles: ['consolidation_prefs'],
  contacts: ['custom_values'],
  custom_fields: ['choices', 'line_forms'],
  customer_statement_email_queue: ['bcc_addresses', 'cc_addresses', 'to_addresses'],
  customer_statement_send_events: ['recipients'],
  document_drafts: ['checks'],
  document_requests: ['notify_user_ids'],
  document_send_events: ['recipients'],
  firm_users: ['capabilities'],
  form_email_queue: ['bcc_addresses', 'cc_addresses', 'to_addresses'],
  fs_company_layouts: ['style_json'],
  fs_layout_templates: ['layout_json'],
  fs_reports: ['columns_json', 'front_matter_json'],
  fs_style_presets: ['style_json'],
  invoice_templates: ['design', 'footer_overrides', 'line_columns'],
  items: ['custom_values'],
  journal_lines: ['custom_values'],
  kpi_definitions: ['formula_jsonb', 'threshold_jsonb'],
  payroll_import_column_mappings: ['transform_rule'],
  payroll_provider_templates: ['column_map', 'file_format_hints'],
  permission_templates: ['permissions'],
  portal_question_messages: ['attachments_json'],
  portal_question_templates: ['variables_jsonb'],
  portal_settings_per_company: ['reminder_cadence_days'],
  portal_settings_per_practice: ['reminder_cadence_days'],
  recurring_document_requests: ['cadence_days', 'notify_user_ids'],
  reminder_schedules: ['cadence_days'],
  reminder_templates: ['variables_jsonb'],
  // Pack templates are portable: portableOptions() drops accountId.
  report_pack_templates: ['items', 'settings'],
  report_templates: ['layout_jsonb', 'theme_jsonb'],
  state_estimate_rule_overrides: ['value'],
  state_estimate_rules: ['value'],
  storage_providers: ['config'],
  suggestion_notify_settings: ['notify_user_ids'],
  tax_est_persons: ['sehi_eligible_months'],
  tax_est_years: ['farmer_gross', 'hsa_coverage', 'itemized', 'person_inputs', 'sch1a', 'withholding'],
  tax_parameter_overrides: ['value'],
  tax_parameters: ['value'],
  tb_row_attachments: ['annotations'],
  tenants: ['practice_settings', 'report_settings', 'share_settings'],
  user_permissions: ['overrides'],
  users: ['display_preferences'],
  vendor_layout_templates: ['field_regions', 'line_table'],
};

/** Text or varchar columns whose name suggests JSON: each must be classified like a json column. */
const TEXT_JSON_NAME = /(json|filter|config|setting|state|payload|options)/i;

/** uuid columns of accounts that are not another account: its key, scope and provenance. */
const ACCOUNTS_OWN_NOT_ACCOUNT = ['id', 'tenant_id', 'company_id', 'import_batch_id'];

/**
 * Text columns whose name suggests JSON, and polymorphic ids, checked to hold
 * no account id (an address state, a mode, another kind of row).
 */
const OTHER_WITHOUT_ACCOUNT_IDS: Record<string, string[]> = {
  // Names, modes and US states, not JSON.
  ai_config: ['statement_extraction_model', 'statement_extraction_provider'],
  bank_statements: ['statement_type'],
  companies: ['category_filter_mode', 'state'],
  contact_tax_exemptions: ['state'],
  contacts: ['billing_state', 'shipping_state'],
  document_requests: ['statement_routing'],
  fs_firm_profiles: ['state'],
  recurring_document_requests: ['statement_routing'],
  tax_param_ai_check_runs: ['state'],
  tb_status: ['workflow_state'],
  vendor_1099_profile: ['address_state'],
  // Encrypted tax-estimator history: what was true when it was taken.
  tax_est_snapshots: ['payload_encrypted'],
  // Polymorphic ids of other kinds: an AI job's bank feed item, attachment or text; a bank or conditional rule;
  // a staff user or portal contact.
  ai_jobs: ['input_id'],
  bank_feed_accept_groups: ['rule_id'],
  bank_feed_items: ['suggested_rule_id'],
  portal_question_messages: ['sender_id'],
  // A request's primary record (entity_type 'account' for an account create or merge): the replay of a past
  // request reads the record it made, merged or not.
  idempotency_keys: ['entity_id', 'state'],
};

const key = (t: string, c: string) => `${t}.${c}`;

async function columns() {
  const r = await db.execute(sql`
    SELECT c.table_name, c.column_name, c.udt_name
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public'`);
  return r.rows as Array<{ table_name: string; column_name: string; udt_name: string }>;
}

describe('account merge schema walk (account-merge-v1)', () => {
  it('classifies every column that may hold an account id', async () => {
    const cols = await columns();
    const fks = (await db.execute(sql`
      SELECT k.conrelid::regclass::text AS table_name, a.attname AS column_name
      FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
      WHERE k.contype = 'f' AND k.confrelid = 'public.accounts'::regclass`)).rows as Array<{ table_name: string; column_name: string }>;

    const classified = new Set(ACCOUNT_REFS.map((r) => key(r.table, r.column)));
    const jsonNone = new Set([JSON_WITHOUT_ACCOUNT_IDS, OTHER_WITHOUT_ACCOUNT_IDS]
      .flatMap((list) => Object.entries(list).flatMap(([t, cs]) => cs.map((c) => key(t, c)))));

    const candidates = new Set<string>();
    for (const f of fks) candidates.add(key(f.table_name.replace(/^public\./, ''), f.column_name));
    const has = (t: string, c: string) => cols.some((x) => x.table_name === t && x.column_name === c);
    for (const c of cols) {
      const isUuid = c.udt_name === 'uuid' || c.udt_name === '_uuid';
      // The chart's own uuid columns (a sub-account's parent, ...), not its keys or provenance.
      if (c.table_name === 'accounts') {
        if (isUuid && !ACCOUNTS_OWN_NOT_ACCOUNT.includes(c.column_name)) candidates.add(key(c.table_name, c.column_name));
        continue;
      }
      if (isUuid && /account/i.test(c.column_name)) candidates.add(key(c.table_name, c.column_name));
      // A polymorphic id: X_id typed by a sibling X_type / X_kind column.
      const poly = /^(.*)_id$/.exec(c.column_name);
      if (isUuid && poly && (has(c.table_name, `${poly[1]}_type`) || has(c.table_name, `${poly[1]}_kind`))) {
        candidates.add(key(c.table_name, c.column_name));
      }
      if (c.udt_name === 'jsonb' || c.udt_name === 'json') candidates.add(key(c.table_name, c.column_name));
      // Text that may hold JSON (saved filters, configs, payloads).
      if ((c.udt_name === 'text' || c.udt_name === 'varchar') && TEXT_JSON_NAME.test(c.column_name)) {
        candidates.add(key(c.table_name, c.column_name));
      }
    }
    const unclassified = [...candidates].filter((k) => !classified.has(k) && !jsonNone.has(k)).sort();
    expect(unclassified, 'add these to ACCOUNT_REFS (account-merge-refs.ts) or JSON_WITHOUT_ACCOUNT_IDS').toEqual([]);

    // Both lists name real columns, and a JSON column is in one list only.
    const existing = new Set(cols.map((c) => key(c.table_name, c.column_name)));
    expect([...classified].filter((k) => !existing.has(k)), 'stale ACCOUNT_REFS entries').toEqual([]);
    expect([...jsonNone].filter((k) => !existing.has(k)), 'stale JSON_WITHOUT_ACCOUNT_IDS entries').toEqual([]);
    expect([...jsonNone].filter((k) => classified.has(k))).toEqual([]);
  });

  it('every entry has its scope and key columns', async () => {
    const cols = await columns();
    const has = (t: string, c: string) => cols.some((x) => x.table_name === t && x.column_name === c);
    const problems: string[] = [];
    for (const r of ACCOUNT_REFS) {
      if (r.action === 'leave' || r.action === 'not_account') {
        if (!r.reason) problems.push(`${r.table}.${r.column}: no reason`);
        continue;
      }
      const scopeCol = { tenant: 'tenant_id', global: 'tenant_id', budget: 'budget_id', company: 'company_id', pack: 'pack_id' }[r.scope ?? 'tenant'];
      if (scopeCol && !has(r.table, scopeCol)) problems.push(`${r.table}: no ${scopeCol} for scope ${r.scope}`);
      for (const k of r.key ?? []) if (!has(r.table, k)) problems.push(`${r.table}: no key column ${k}`);
      if (r.txnColumn && !has(r.table, r.txnColumn)) problems.push(`${r.table}: no ${r.txnColumn}`);
      if (['json', 'check_settings', 'fs_layout'].includes(r.action) && !r.textJson) {
        const c = cols.find((x) => x.table_name === r.table && x.column_name === r.column);
        if (c && c.udt_name !== 'jsonb') problems.push(`${r.table}.${r.column}: json action on ${c.udt_name}`);
      }
      // The JSON actions rewrite row by row, by id.
      if (['json', 'check_settings', 'fs_layout'].includes(r.action) && !has(r.table, 'id')) problems.push(`${r.table}: no id for ${r.action}`);
      for (const k of r.cascades ?? []) if (!has(k.table, k.column)) problems.push(`${r.table}: no cascade column ${k.table}.${k.column}`);
      // Only refusals may look at tenant-less shared rows; a merge writes only its own tenant's rows.
      if (r.scope === 'global' && r.action !== 'refuse') problems.push(`${r.table}.${r.column}: global scope must refuse`);
    }
    expect(problems).toEqual([]);
  });

  it('a re-pointed column is in no unique index the merge does not handle', async () => {
    const idx = (await db.execute(sql`
      SELECT t.relname AS table_name, i.relname AS index_name, pg_get_indexdef(x.indexrelid) AS def,
        ARRAY(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = x.indrelid AND a.attnum = ANY(x.indkey))::text[] AS cols
      FROM pg_index x JOIN pg_class t ON t.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE x.indisunique AND n.nspname = 'public'`)).rows as Array<{ table_name: string; index_name: string; def: string; cols: string[] }>;
    const cols = await columns();
    const problems: string[] = [];
    for (const r of ACCOUNT_REFS) {
      if (!['repoint', 'repoint_unique', 'combine'].includes(r.action)) continue;
      const tableCols = cols.filter((c) => c.table_name === r.table).map((c) => c.column_name);
      for (const i of idx.filter((x) => x.table_name === r.table)) {
        // Every column the index reads: plain ones and those inside an expression (COALESCE(account_id, ...)) or its WHERE.
        const body = i.def.replace(/^.*? USING \w+ /, '');
        const used = tableCols.filter((c) => i.cols.includes(c) || new RegExp(`\\b${c}\\b`).test(body));
        if (!used.includes(r.column)) continue;
        if (r.action === 'repoint') { problems.push(`${r.table}.${r.column} is in unique index ${i.index_name}`); continue; }
        const allowed = new Set([r.column, 'tenant_id', ...(r.key ?? []), ...(r.action === 'combine' ? ['budget_id', 'period_index'] : [])]);
        const outside = used.filter((c) => !allowed.has(c));
        if (outside.length > 0) problems.push(`${r.table}.${r.column}: unique ${i.index_name} also has ${outside.join(', ')}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
