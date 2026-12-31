// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Tenant portability plan (U-05 tenant archives).
 *
 * The plan is generated from the LIVE schema and fails closed: every public
 * BASE TABLE lands in exactly one bucket (rule 0), and every object the
 * archive format cares about (primary keys, unique indexes, references to
 * rows outside the tenant, secret-looking columns, jsonb config, file
 * columns, triggers) must be classified in one of the tables below or
 * `buildPortabilityPlan()` throws an `UNCLASSIFIED_*` error. The matching
 * test (plan.test.ts) runs against the live schema, so a migration that adds
 * a table, column, index or trigger fails CI until someone classifies it.
 *
 * Only the classification tables are hand-maintained; projections, scope
 * SQL and the FK order are derived.
 *
 * Buckets:
 *   tenant    has tenant_id; exported WHERE tenant_id = $1 (nullable
 *             tenant_id tables are tenant for those rows only)
 *   child     no tenant_id; reached through CHILD_TABLES (column -> parent)
 *   identity  tenants, users, user_tenant_access (dedicated sections)
 *   global    install-wide reference or config data (never exported;
 *             references into it map by natural key or pass through)
 *   excluded  deliberately not archived; each entry has a closed category
 */

import { sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { DESKTOP_UNMOUNTED } from '../../desktop/features.js';
import { SECRET_KEY_PATTERN } from '../../utils/secret-keys.js';
import { INTAKE_SETTINGS_DEFAULT_JSON } from '@kis-books/shared';

export type DbLike = Pick<typeof db, 'execute'>;

// ── Closed enums ─────────────────────────────────────────────────────

export type Bucket = 'tenant' | 'child' | 'identity' | 'global' | 'excluded';

export type ExcludedCategory =
  | 'secret'
  | 'session-token'
  | 'job-bookkeeping'
  | 'derived'
  | 'provenance'
  | 'server-feature';

export const EXCLUDED_CATEGORIES: readonly ExcludedCategory[] = [
  'secret', 'session-token', 'job-bookkeeping', 'derived', 'provenance', 'server-feature',
];

/** `tenant` (has tenant_id), `child-of:<parent>`, or `none` (install-level, never deleted with a tenant). */
export type ExcludedScope = 'tenant' | `child-of:${string}` | 'none';

export interface ExcludedTable {
  category: ExcludedCategory;
  scope: ExcludedScope;
  reason: string;
  /** server-feature: the DESKTOP_UNMOUNTED family prefix the table belongs to. */
  family?: string;
  /** server-feature: the table has a NOT NULL firm_id column (firm-keyed). */
  firmKeyed?: true;
  /** server-feature: the table has a NOT NULL FK into this excluded table (rule 4c cascade). */
  cascadeOf?: string;
}

export type PkShape = 'uuid' | 'omit-pk' | 'no-pk';

export type GlobalRefStrategy = 'pass-through' | 'map-by-natural-key' | 'null-on-missing' | 'refuse';

/**
 * Rule 4b soft references (uuid / uuid[] columns without an FK):
 *   tenant-ref:<table>    remapped by substitution; a dangling target is an export warning
 *   mixed-ref:<table>     the target table has nullable tenant_id: tenant rows remap,
 *                         system rows map by NATURAL_KEYS, else null
 *   global-ref:<table>    maps by NATURAL_KEYS of that global table, else null
 *   global-ref:null       always nulled on export (no portable key)
 *   excluded-ref:<table>  rule 4c: nullable column into an excluded table, nulled on export
 *   identity              a users id, mapped by the identity rules
 *   polymorphic           an id whose table depends on a sibling type column; remapped
 *                         when it is in the id map, never checked for dangling
 *   opaque                an id that is not a row reference
 */
export type SoftRefClass =
  | `tenant-ref:${string}`
  | `mixed-ref:${string}`
  | `global-ref:${string}`
  | `excluded-ref:${string}`
  | 'identity'
  | 'polymorphic'
  | 'opaque';

export type UniqueIndexRule = 'regenerate' | 'null' | 'force-false';

export type JsonConfigClass = 'plain' | 'contains-ids' | 'secret';

export type FileResolverKind =
  | 'provider-key'
  | 'provider-path-mirror'
  | 'upload-encrypted'
  | 'upload-relative'
  | 'logo-url'
  | 'null'
  | 'external'
  | 'not-a-file';

export interface FileColumnRule {
  resolver: FileResolverKind;
  /** provider-key: storage domain of the new key (storage/storage-keys.ts). */
  domain?: 'attachments' | 'reports' | 'w9' | 'receipts' | 'documents' | 'question-attachments';
  /** provider-key: a column holding a legacy `/uploads/<key>` path used when the key is NULL. */
  fallbackPathColumn?: string;
  /** provider-path-mirror: the key column this path mirrors as `/uploads/<key>`. */
  mirrorOf?: string;
  /** provider-key: an integer size column checked against the bundled bytes. */
  sizeColumn?: string;
  /** upload-encrypted: a sha256 column of the plaintext image. */
  sha256Column?: string;
}

export type TriggerClass =
  | 'fires-ok'
  | 'insert-safe'
  | `delete-guard:${string}`
  | `delete-side-effect:${string}`;

export interface SecretColumnRule {
  /**
   * keep: travels as stored; redact: NULL (or `replacement`) on export;
   * reencrypt (M5): ciphertext under this install's key is decrypted on
   * export, travels in plaintext inside the passphrase-encrypted archive,
   * is encrypted again under the importing install's key, verified by
   * decrypt-and-compare, and is left out of the content digest.
   */
  action: 'keep' | 'redact' | 'reencrypt';
  reason: string;
  /** redact: SQL literal written instead of NULL (for NOT NULL columns without a default). */
  replacement?: string;
}

export interface VolatileColumn {
  /** The browse-test case or lifecycle action that changes the column without a business edit. */
  producedBy: string;
}

/** `keep`: an informational pointer (provenance) that may outlive the tenant it names. */
export type CrossTenantAction = 'set-null' | 'delete' | 'keep';

// ── Classification tables (hand-maintained, verified by the plan test) ──

export const IDENTITY_TABLES = ['tenants', 'users', 'user_tenant_access'] as const;

/** The only tables with an integer PK the archive may omit and regenerate. */
export const KNOWN_SELF_REFERENCES: readonly string[] = ['tax_est_scenarios.source_scenario_id'];

/** Install-wide reference and config data. Referenced rows map by NATURAL_KEYS or pass through. */
export const GLOBAL_TABLES: Record<string, string> = {
  ai_config: 'install AI configuration (singleton)',
  ai_prompt_templates: 'shipped and custom AI prompt templates',
  check_registry: 'review-check registry keyed by check_key (identical on every install)',
  coa_templates: 'chart-of-accounts templates (boot-seeded; mapped by slug)',
  desktop_maintenance: 'desktop maintenance hold of this install (U-293; never exported)',
  change_feed: 'desktop change feed of this install (U-294; ids only, kept 7 days; never exported)',
  change_feed_state: 'desktop change feed epoch of this install (U-294; never exported)',
  global_rule_submissions: 'install-level bank-rule submissions queue',
  knowledge_articles: 'help knowledge base',
  mcp_config: 'install MCP configuration',
  plaid_config: 'install Plaid credentials (never exported)',
  report_letters: 'super-admin report letter library (mapped by letter_type + name)',
  report_pack_templates: 'install report pack templates',
  staff_ip_allowlist: 'install staff IP allowlist',
  state_estimate_rules: 'shipped state tax estimate rules',
  state_estimate_rule_overrides: 'install overrides of state estimate rules',
  system_settings: 'install settings',
  tax_code_seed_versions: 'shipped tax code seed versions (mapped by tax_year + source_file_hash)',
  tax_codes: 'shipped tax codes',
  tax_parameters: 'shipped tax parameters',
  tax_parameter_overrides: 'install overrides of tax parameters',
  tax_param_ai_check_runs: 'install-level AI checks of tax parameters',
  tax_param_ai_checks: 'install-level AI checks of tax parameters',
  tax_est_adjustment_types: 'tax estimator adjustment types (system rows and firm rows)',
  tfa_config: 'install two-factor configuration',
};

/** Child tables (no tenant_id): `table -> { column, parent }`; the parent is a tenant or child table. */
export const CHILD_TABLES: Record<string, { column: string; parent: string }> = {
  budget_lines: { column: 'budget_id', parent: 'budgets' },
  budget_periods: { column: 'budget_id', parent: 'budgets' },
  reconciliation_lines: { column: 'reconciliation_id', parent: 'reconciliations' },
  deposit_lines: { column: 'deposit_id', parent: 'transactions' },
  payroll_import_rows: { column: 'session_id', parent: 'payroll_import_sessions' },
  payroll_import_errors: { column: 'session_id', parent: 'payroll_import_sessions' },
  payroll_import_column_mappings: { column: 'session_id', parent: 'payroll_import_sessions' },
  payroll_check_register_rows: { column: 'session_id', parent: 'payroll_import_sessions' },
  // U-261 (0282): parsed Bulk Import rows, one per row of a session.
  import_rows: { column: 'session_id', parent: 'import_sessions' },
  accountant_company_exclusions: { column: 'company_id', parent: 'companies' },
  portal_contact_companies: { column: 'company_id', parent: 'companies' },
  portal_settings_per_company: { column: 'company_id', parent: 'companies' },
  // company_id is nullable with no FK: rows with NULL company_id are install-level and out of scope.
  mcp_request_log: { column: 'company_id', parent: 'companies' },
  report_comments: { column: 'instance_id', parent: 'report_instances' },
  report_ai_summaries: { column: 'instance_id', parent: 'report_instances' },
  finding_events: { column: 'finding_id', parent: 'findings' },
  report_pack_items: { column: 'pack_id', parent: 'report_packs' },
  portal_question_messages: { column: 'question_id', parent: 'portal_questions' },
  portal_question_attachments: { column: 'question_id', parent: 'portal_questions' },
  reminder_suppressions: { column: 'contact_id', parent: 'portal_contacts' },
  // Children of excluded tables (delete plan only; never archived).
  share_session_participants: { column: 'session_id', parent: 'share_sessions' },
  share_session_audit: { column: 'session_id', parent: 'share_sessions' },
  portal_passwords: { column: 'contact_id', parent: 'portal_contacts' },
};

/**
 * Rule 1. Tables deliberately left out of tenant archives, with a closed
 * category and a scope. Starts from the system-backup exclusions
 * (backup-table-plan.ts) and adds credentials, server-only features,
 * derived data and install bookkeeping.
 */
export const EXCLUDED_TENANT_ARCHIVE_TABLES: Record<string, ExcludedTable> = {
  // session-token ────────────────────────────────────────────────────
  sessions: { category: 'session-token', scope: 'tenant', reason: 'refresh-token hashes; users re-login after a restore' },
  portal_contact_sessions: { category: 'session-token', scope: 'tenant', reason: 'portal session tokens' },
  portal_magic_links: { category: 'session-token', scope: 'tenant', reason: 'one-time portal login tokens' },
  password_reset_tokens: { category: 'session-token', scope: 'none', reason: 'one-time reset tokens keyed by user' },
  magic_links: { category: 'session-token', scope: 'none', reason: 'one-time passwordless login tokens keyed by user' },
  tfa_codes: { category: 'session-token', scope: 'none', reason: 'one-time OTP codes keyed by user' },
  tfa_trusted_devices: { category: 'session-token', scope: 'none', reason: 'trusted-device fingerprints keyed by user' },
  oauth_authorization_codes: { category: 'session-token', scope: 'none', reason: 'OAuth code-exchange state' },
  // secret ───────────────────────────────────────────────────────────
  api_keys: { category: 'secret', scope: 'tenant', reason: 'API key hashes; install-local credentials are never restored' },
  storage_providers: { category: 'secret', scope: 'tenant', reason: 'cloud storage provider OAuth tokens' },
  passkeys: { category: 'secret', scope: 'none', reason: 'WebAuthn credentials keyed by user' },
  portal_identities: { category: 'secret', scope: 'none', reason: 'install-wide portal login identities with password hashes' },
  portal_passwords: { category: 'secret', scope: 'child-of:portal_contacts', reason: 'portal contact password hashes' },
  plaid_items: { category: 'secret', scope: 'none', reason: 'Plaid item access tokens' },
  oauth_clients: { category: 'secret', scope: 'none', reason: 'OAuth client secrets' },
  oauth_tokens: { category: 'secret', scope: 'none', reason: 'OAuth access and refresh token hashes' },
  desktop_portal_reset: { category: 'secret', scope: 'none', reason: 'firm link and open password-reset request of this install (0317, portal-reset-v1)' },
  auth_identities: { category: 'job-bookkeeping', scope: 'none', reason: 'single sign-on identity links of this install (0300); a restored company signs in again and is linked anew' },
  auth_settings: { category: 'job-bookkeeping', scope: 'none', reason: 'single sign-on settings of this install (0300; its client secret is wrapped with the install key)' },
  auth_revocations: { category: 'job-bookkeeping', scope: 'none', reason: 'single sign-on sign-out list of this install (0300); entries live minutes' },
  auth_sessions_oidc: { category: 'session-token', scope: 'none', reason: 'single sign-on session rows (0300), with the identity provider id_token' },
  // job-bookkeeping ──────────────────────────────────────────────────
  backup_runs: { category: 'job-bookkeeping', scope: 'none', reason: 'appliance backup run log (tenant_id is nulled on delete)' },
  storage_migrations: { category: 'job-bookkeeping', scope: 'tenant', reason: 'storage-provider migration job records' },
  batch_save_requests: { category: 'job-bookkeeping', scope: 'tenant', reason: 'POST /batch/save Idempotency-Key replay records (0226); a restored company starts with none' },
  idempotency_keys: { category: 'job-bookkeeping', scope: 'tenant', reason: 'Idempotency-Key replay records (0229, U-18); a restored company starts with none' },
  bank_feed_accept_groups: { category: 'job-bookkeeping', scope: 'tenant', reason: 'bank feed Accept/Undo records (0268, U-169); a restored company starts with none: its accepted rows stay accepted and Undo answers FEED_ITEM_NOT_ACCEPTED for them' },
  mcp_confirmations: { category: 'session-token', scope: 'tenant', reason: 'one-time MCP confirmation code hashes (0316), 10 minutes; rows for no client have no tenant and go with the user' },
  mcp_daily_counts: { category: 'job-bookkeeping', scope: 'tenant', reason: 'daily MCP limits per person (0316); a restored company starts at zero' },
  integrity_runs: { category: 'job-bookkeeping', scope: 'tenant', reason: 'Verify Data runs (0290, U-12) of this install; a restored company starts with none' },
  bank_feed_accept_group_items: { category: 'job-bookkeeping', scope: 'tenant', reason: 'bank feed Undo records (0268, U-169): prior_state holds ids an archive import does not remap, so a restored company starts with none' },
  // derived ──────────────────────────────────────────────────────────
  gl_version_stamps: { category: 'derived', scope: 'tenant', reason: 'rebuilt by the 0144 triggers on insert; archived rows would violate uniq_gl_version_stamps' },
  // provenance ───────────────────────────────────────────────────────
  tenant_archive_imports: { category: 'provenance', scope: 'tenant', reason: 'install-local import provenance (0217)' },
  // server-feature: route families the desktop edition does not mount ─
  bank_connect_invites: { category: 'server-feature', scope: 'tenant', family: '/api/bank-connect', reason: 'public bank-connect links' },
  plaid_account_mappings: { category: 'server-feature', scope: 'tenant', family: '/api/v1/plaid', reason: 'Plaid account mappings' },
  plaid_item_activity: { category: 'server-feature', scope: 'tenant', family: '/api/v1/plaid', reason: 'Plaid item activity' },
  plaid_accounts: { category: 'server-feature', scope: 'none', family: '/api/v1/plaid', reason: 'Plaid accounts' },
  plaid_webhook_log: { category: 'server-feature', scope: 'none', family: '/api/v1/plaid', reason: 'Plaid webhook log' },
  share_sessions: { category: 'server-feature', scope: 'tenant', family: '/api/v1/share', reason: 'peer screen share (Redis)' },
  share_session_participants: { category: 'server-feature', scope: 'child-of:share_sessions', family: '/api/v1/share', reason: 'peer screen share participants' },
  share_session_audit: { category: 'server-feature', scope: 'child-of:share_sessions', family: '/api/v1/share', reason: 'peer screen share audit (append-only trigger)' },
  stripe_webhook_log: { category: 'server-feature', scope: 'tenant', family: '/api/v1/stripe', reason: 'Stripe webhook log' },
  firm_invites: { category: 'server-feature', scope: 'tenant', family: '/api/v1/firm-invites', reason: 'accounting-firm invitations' },
  firms: { category: 'server-feature', scope: 'none', family: '/api/v1/firms', reason: 'accounting firms' },
  tailscale_audit_log: { category: 'server-feature', scope: 'none', family: '/api/v1/admin/tailscale', reason: 'Tailscale audit log' },
  // server-feature: firm-keyed (firm_id NOT NULL) ─────────────────────
  tenant_firm_assignments: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'firm assignment of a tenant' },
  tenant_firm_tag_bindings: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'firm tag template bindings' },
  tenant_firm_account_mappings: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'firm global-rule account mappings' },
  tenant_firm_contact_mappings: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'firm global-rule vendor mappings' },
  help_requests: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'Live Help queue and log (365 days)' },
  pm_client_links: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'practice-management client links' },
  tax_est_payments: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'firm tax-estimator payments' },
  tax_est_sch_ai_snapshots: { category: 'server-feature', scope: 'tenant', firmKeyed: true, reason: 'firm tax-estimator AI snapshots' },
  firm_users: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm staff membership' },
  firm_integrations: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm integration credentials' },
  firm_peers: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm peer connections' },
  firm_tag_templates: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm tag templates' },
  tax_est_firm_settings: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm tax-estimator settings' },
  firm_rule_suggestion_settings: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm suggested-global-rule thresholds' },
  firm_rule_suggestion_dismissals: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm dismissed rule suggestions' },
  firm_help_settings: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm Live Help hours and contact' },
  tax_est_taxpayers: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm tax-estimator taxpayers' },
  tax_est_taxpayer_staff: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm tax-estimator staff assignments' },
  tax_est_snapshots: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm tax-estimator snapshots' },
  tax_est_dashboard_summaries: { category: 'server-feature', scope: 'none', firmKeyed: true, reason: 'firm tax-estimator dashboard summaries' },
  // server-feature: NOT NULL reference into an excluded table (rule 4c cascade) ─
  tax_est_adjustments: { category: 'server-feature', scope: 'tenant', cascadeOf: 'tax_est_scenarios', reason: 'rows belong to a firm taxpayer scenario' },
  tax_est_links: { category: 'server-feature', scope: 'tenant', cascadeOf: 'tax_est_persons', reason: 'rows belong to a firm taxpayer person' },
  tax_est_persons: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_taxpayers', reason: 'firm taxpayer persons' },
  tax_est_years: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_taxpayers', reason: 'firm taxpayer years' },
  tax_est_dependents: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_taxpayers', reason: 'firm taxpayer dependents' },
  tax_est_outside_entities: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_taxpayers', reason: 'firm taxpayer outside entities' },
  tax_est_outside_entity_years: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_outside_entities', reason: 'firm taxpayer outside entity years' },
  tax_est_scenarios: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_taxpayers', reason: 'firm taxpayer scenarios' },
  tax_est_state_rows: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_scenarios', reason: 'firm taxpayer scenario state rows' },
  tax_est_taxpayer_contacts: { category: 'server-feature', scope: 'none', cascadeOf: 'tax_est_taxpayers', reason: 'firm taxpayer portal contacts' },
};

/** Rule 4a. Natural keys of global tables that get fresh ids on every install. */
export const NATURAL_KEYS: Record<string, { columns: string[]; orderBy?: string }> = {
  coa_templates: { columns: ['slug'] },
  tax_code_seed_versions: { columns: ['tax_year', 'source_file_hash'] },
  payroll_provider_templates: { columns: ['provider_key', 'name'] },
  report_letters: { columns: ['letter_type', 'name'] },
  // No unique constraint: the active row wins, then the newest.
  ai_prompt_templates: { columns: ['task_type', 'provider', 'version'], orderBy: 'is_active DESC, created_at DESC' },
  fs_layout_templates: { columns: ['name'] },
  fs_style_presets: { columns: ['builtin_key'] },
};

/** Rule 4a. Every FK from an archived table to a global table, enumerated from pg_constraint. */
export const GLOBAL_FK_RULES: Record<string, GlobalRefStrategy> = {
  'check_params_overrides.check_key': 'pass-through',
  'check_suppressions.check_key': 'pass-through',
  'findings.check_key': 'pass-through',
  'company_tax_profiles.pinned_seed_version_id': 'map-by-natural-key',
  'report_packs.letter_id': 'map-by-natural-key',
};

/** Rule 4b. Every uuid / uuid[] column on an archived or identity table that is not an FK. */
export const SOFT_REFS: Record<string, SoftRefClass> = {
  'account_tax_assignments.company_id': 'tenant-ref:companies',
  'account_tax_assignments.account_id': 'tenant-ref:accounts',
  'account_tax_assignments.assigned_by': 'identity',
  'accountant_company_exclusions.user_id': 'identity',
  'accountant_company_exclusions.company_id': 'tenant-ref:companies',
  'accounts.parent_id': 'tenant-ref:accounts',
  'accounts.merged_into_id': 'tenant-ref:accounts',
  'accounts.company_id': 'tenant-ref:companies',
  'accrual_entries.transaction_id': 'tenant-ref:transactions',
  'accrual_entries.posted_by': 'identity',
  'accrual_schedules.company_id': 'tenant-ref:companies',
  'accrual_schedules.contact_id': 'tenant-ref:contacts',
  'accrual_schedules.source_transaction_id': 'tenant-ref:transactions',
  'accrual_schedules.balance_account_id': 'tenant-ref:accounts',
  'accrual_schedules.recognition_account_id': 'tenant-ref:accounts',
  'accrual_schedules.created_by': 'identity',
  'activity_units.company_id': 'tenant-ref:companies',
  'ai_jobs.input_id': 'polymorphic',
  'annual_1099_filings.exported_by': 'identity',
  'annual_1099_filings.correction_of': 'tenant-ref:annual_1099_filings',
  'annual_1099_filings.firm_id': 'excluded-ref:firms',
  'attachments.attachable_id': 'polymorphic',
  'attachments.company_id': 'tenant-ref:companies',
  // A draft key (U-183), like attachable_id of a 'draft' row: remapped the same way, so the two still agree.
  'attachments.source_draft_key': 'polymorphic',
  'audit_log.user_id': 'identity',
  'audit_log.entity_id': 'polymorphic',
  'audit_log.company_id': 'tenant-ref:companies',
  // U-297: the agent action a row belongs to (an audit fact, never joined).
  // Since mcp-backup-v1 the mcp_actions rows travel too, so the id is
  // substituted with theirs like any mapped token.
  'audit_log.action_id': 'opaque',
  'bank_connection_identities.created_by': 'identity',
  'bank_import_batches.account_id': 'tenant-ref:accounts',
  'bank_import_batches.created_by': 'identity',
  'bank_import_batches.undone_by': 'identity',
  'bank_connections.account_id': 'tenant-ref:accounts',
  'bank_connections.company_id': 'tenant-ref:companies',
  'bank_feed_items.bank_connection_id': 'tenant-ref:bank_connections',
  'bank_feed_items.possible_duplicate_of': 'tenant-ref:bank_feed_items',
  'bank_feed_items.matched_transaction_id': 'tenant-ref:transactions',
  'bank_feed_items.suggested_account_id': 'tenant-ref:accounts',
  'bank_feed_items.suggested_contact_id': 'tenant-ref:contacts',
  'bank_feed_items.company_id': 'tenant-ref:companies',
  'bank_feed_items.assigned_account_id': 'tenant-ref:accounts',
  'bank_feed_items.assigned_contact_id': 'tenant-ref:contacts',
  'bank_feed_items.assigned_tag_id': 'tenant-ref:tags',
  'bank_feed_items.assigned_by': 'identity',
  'bank_feed_items.close_reviewed_by': 'identity',
  // U-166 (0265): the matched bank line; U-168 (0266): the staging rule, a
  // conditional_rules or bank_rules id by suggested_rule_kind.
  'bank_feed_items.matched_journal_line_id': 'tenant-ref:journal_lines',
  'bank_feed_items.suggested_rule_id': 'polymorphic',
  'bank_rules.bank_account_id': 'tenant-ref:accounts',
  'bank_rules.assign_account_id': 'tenant-ref:accounts',
  'bank_rules.assign_contact_id': 'tenant-ref:contacts',
  'bank_rules.company_id': 'tenant-ref:companies',
  'bank_statements.company_id': 'tenant-ref:companies',
  'bill_captures.uploaded_by_user_id': 'identity',
  'bill_payment_applications.company_id': 'tenant-ref:companies',
  'bill_payment_applications.payment_id': 'tenant-ref:transactions',
  'bill_payment_applications.bill_id': 'tenant-ref:transactions',
  // Billable cost links (U-128, migration 0245): which invoice bills which
  // cost line. The partial unique index (tenant_id, source_line_id) holds a
  // remapped column.
  'billable_cost_links.company_id': 'tenant-ref:companies',
  'billable_cost_links.source_transaction_id': 'tenant-ref:transactions',
  'billable_cost_links.source_line_id': 'tenant-ref:journal_lines',
  'billable_cost_links.invoice_id': 'tenant-ref:transactions',
  'billable_cost_links.markup_account_id': 'tenant-ref:accounts',
  'billable_cost_links.created_by': 'identity',
  'billable_cost_links.released_by': 'identity',
  'budget_lines.budget_id': 'tenant-ref:budgets',
  'budget_lines.account_id': 'tenant-ref:accounts',
  'budgets.company_id': 'tenant-ref:companies',
  'budgets.created_by': 'identity',
  'categorization_history.account_id': 'tenant-ref:accounts',
  'categorization_history.contact_id': 'tenant-ref:contacts',
  'chat_conversations.user_id': 'identity',
  'check_params_overrides.company_id': 'tenant-ref:companies',
  'check_runs.company_id': 'tenant-ref:companies',
  'check_signature_users.granted_by': 'identity',
  'check_signatures.created_by': 'identity',
  'check_suppressions.company_id': 'tenant-ref:companies',
  'check_suppressions.created_by': 'identity',
  'client_category_suggestions.transaction_id': 'tenant-ref:transactions',
  'client_category_suggestions.reviewed_by': 'identity',
  'client_category_suggestions.resolved_account_id': 'tenant-ref:accounts',
  'client_category_suggestions.posted_transaction_id': 'tenant-ref:transactions',
  'client_category_suggestions.submitted_by_user_id': 'identity',
  'client_category_suggestions.resolved_contact_id': 'tenant-ref:contacts',
  'close_checklist_signoffs.company_id': 'tenant-ref:companies',
  'close_checklist_signoffs.completed_by': 'identity',
  'closes.company_id': 'tenant-ref:companies',
  'closes.prepared_by': 'identity',
  'closes.reviewed_by': 'identity',
  'companies.bill_discount_account_id': 'tenant-ref:accounts',
  'companies.billable_markup_account_id': 'tenant-ref:accounts',
  // Bounced-payment preferences (U-132, migration 0247).
  'companies.nsf_bank_fee_account_id': 'tenant-ref:accounts',
  'companies.nsf_fee_income_account_id': 'tenant-ref:accounts',
  // Receive Payment settings (U-133, U-134, migration 0248).
  'companies.write_off_account_id': 'tenant-ref:accounts',
  'companies.sales_discount_account_id': 'tenant-ref:accounts',
  'companies.lock_date_set_by': 'identity',
  'company_tax_profiles.company_id': 'tenant-ref:companies',
  // Per-company 1099 thresholds (U-215, migration 0280); company_id is an FK.
  'company_1099_thresholds.updated_by': 'identity',
  'conditional_rule_audit.bank_feed_item_id': 'tenant-ref:bank_feed_items',
  'conditional_rule_audit.transaction_id': 'tenant-ref:transactions',
  'conditional_rule_audit.effective_firm_id': 'excluded-ref:firms',
  'conditional_rules.company_id': 'tenant-ref:companies',
  'conditional_rules.created_by': 'identity',
  'conditional_rules.owner_user_id': 'identity',
  'conditional_rules.forked_from_global_id': 'global-ref:null',
  'contacts.default_expense_account_id': 'tenant-ref:accounts',
  'contacts.company_id': 'tenant-ref:companies',
  // The client's price level (U-40, migration 0243).
  'contacts.price_level_id': 'tenant-ref:price_levels',
  'daily_sales_entries.company_id': 'tenant-ref:companies',
  'daily_sales_entries.template_id': 'tenant-ref:daily_sales_templates',
  'daily_sales_entries.transaction_id': 'tenant-ref:transactions',
  'daily_sales_entries.tag_id': 'tenant-ref:tags',
  'daily_sales_entries.created_by': 'identity',
  'daily_sales_entry_values.entry_id': 'tenant-ref:daily_sales_entries',
  'daily_sales_entry_values.template_line_id': 'tenant-ref:daily_sales_template_lines',
  'daily_sales_entry_values.tag_id': 'tenant-ref:tags',
  'daily_sales_template_lines.template_id': 'tenant-ref:daily_sales_templates',
  'daily_sales_template_lines.account_id': 'tenant-ref:accounts',
  'daily_sales_template_lines.tag_id': 'tenant-ref:tags',
  'daily_sales_template_lines.sales_tax_id': 'tenant-ref:sales_tax_items',
  'daily_sales_template_lines.tax_code_id': 'tenant-ref:sales_tax_codes',
  'daily_sales_templates.company_id': 'tenant-ref:companies',
  'daily_sales_templates.default_tag_id': 'tenant-ref:tags',
  'deposit_lines.deposit_id': 'tenant-ref:transactions',
  'deposit_lines.source_transaction_id': 'tenant-ref:transactions',
  // Document drafts and vendor layouts (U-92, migration 0233).
  'document_drafts.converted_by': 'identity',
  'document_drafts.created_by': 'identity',
  // Form send history (U-126, migration 0242).
  'document_send_events.company_id': 'tenant-ref:companies',
  'document_send_events.transaction_id': 'tenant-ref:transactions',
  'document_send_events.user_id': 'identity',
  'document_requests.reviewed_by': 'identity',
  'document_requests.bank_connection_id': 'tenant-ref:bank_connections',
  'duplicate_dismissals.transaction_id_a': 'tenant-ref:transactions',
  'duplicate_dismissals.transaction_id_b': 'tenant-ref:transactions',
  'duplicate_dismissals.dismissed_by': 'identity',
  'duplicate_dismissals.company_id': 'tenant-ref:companies',
  'email_templates.company_id': 'tenant-ref:companies',
  'extracted_records.job_id': 'tenant-ref:extraction_jobs',
  'extraction_jobs.company_id': 'tenant-ref:companies',
  'extraction_pages.job_id': 'tenant-ref:extraction_jobs',
  'extraction_review_queue.job_id': 'tenant-ref:extraction_jobs',
  'extraction_review_queue.reviewer': 'identity',
  'finding_events.user_id': 'identity',
  // Email Outbox of forms (U-127, migration 0244): the message only; the PDF
  // is made at send time (Q-P20q), so archives carry no attachment bytes.
  'form_email_queue.company_id': 'tenant-ref:companies',
  'form_email_queue.transaction_id': 'tenant-ref:transactions',
  'form_email_queue.user_id': 'identity',
  'form_email_queue.action_id': 'opaque',
  // Customer statements (U-112 / U-140, migration 0250): snapshots are display data with no ids.
  'customer_statement_runs.company_id': 'tenant-ref:companies',
  'customer_statement_runs.created_by': 'identity',
  'customer_statements.run_id': 'tenant-ref:customer_statement_runs',
  'customer_statements.company_id': 'tenant-ref:companies',
  'customer_statements.contact_id': 'tenant-ref:contacts',
  // The statement layout a run chose (U-340, migration 0306; NULL = the statement default).
  'customer_statements.layout_id': 'tenant-ref:invoice_templates',
  'customer_statement_send_events.company_id': 'tenant-ref:companies',
  'customer_statement_send_events.customer_statement_id': 'tenant-ref:customer_statements',
  'customer_statement_send_events.user_id': 'identity',
  'customer_statement_email_queue.company_id': 'tenant-ref:companies',
  'customer_statement_email_queue.customer_statement_id': 'tenant-ref:customer_statements',
  'customer_statement_email_queue.user_id': 'identity',
  'customer_statement_email_queue.action_id': 'opaque',
  // Finance charges (U-141, migration 0251).
  'companies.finance_charge_income_account_id': 'tenant-ref:accounts',
  'finance_charge_runs.company_id': 'tenant-ref:companies',
  'finance_charge_runs.created_by': 'identity',
  'finance_charge_assessments.run_id': 'tenant-ref:finance_charge_runs',
  'finance_charge_assessments.company_id': 'tenant-ref:companies',
  'finance_charge_assessments.contact_id': 'tenant-ref:contacts',
  'finance_charge_assessments.invoice_id': 'tenant-ref:transactions',
  'finance_charge_sources.assessment_id': 'tenant-ref:finance_charge_assessments',
  'finance_charge_sources.company_id': 'tenant-ref:companies',
  'finance_charge_sources.invoice_id': 'tenant-ref:transactions',
  // Sales tax (U-147 / U-148, migration 0252).
  'companies.default_sales_tax_id': 'tenant-ref:sales_tax_items',
  'contacts.default_sales_tax_id': 'tenant-ref:sales_tax_items',
  'contacts.tax_code_id': 'tenant-ref:sales_tax_codes',
  'items.tax_code_id': 'tenant-ref:sales_tax_codes',
  'transactions.sales_tax_id': 'tenant-ref:sales_tax_items',
  'journal_lines.tax_code_id': 'tenant-ref:sales_tax_codes',
  'sales_tax_agencies.company_id': 'tenant-ref:companies',
  'sales_tax_agencies.vendor_id': 'tenant-ref:contacts',
  'sales_tax_items.company_id': 'tenant-ref:companies',
  'sales_tax_items.agency_id': 'tenant-ref:sales_tax_agencies',
  'sales_tax_group_members.company_id': 'tenant-ref:companies',
  'sales_tax_group_members.group_id': 'tenant-ref:sales_tax_items',
  'sales_tax_group_members.item_id': 'tenant-ref:sales_tax_items',
  'sales_tax_codes.company_id': 'tenant-ref:companies',
  // Inventory costing (U-157, migration 0259).
  'inventory_movements.company_id': 'tenant-ref:companies',
  'inventory_movements.item_id': 'tenant-ref:items',
  'inventory_movements.transaction_id': 'tenant-ref:transactions',
  'inventory_movements.source_transaction_id': 'tenant-ref:transactions',
  'journal_lines.inventory_movement_id': 'tenant-ref:inventory_movements',
  // Units of measure (U-161, migration 0260).
  'unit_sets.company_id': 'tenant-ref:companies',
  'unit_set_units.company_id': 'tenant-ref:companies',
  'unit_set_units.unit_set_id': 'tenant-ref:unit_sets',
  'items.unit_set_id': 'tenant-ref:unit_sets',
  'items.default_purchase_unit_id': 'tenant-ref:unit_set_units',
  'items.default_sale_unit_id': 'tenant-ref:unit_set_units',
  'journal_lines.unit_id': 'tenant-ref:unit_set_units',
  'transaction_tax_lines.company_id': 'tenant-ref:companies',
  'transaction_tax_lines.transaction_id': 'tenant-ref:transactions',
  'transaction_tax_lines.sales_tax_id': 'tenant-ref:sales_tax_items',
  'transaction_tax_lines.tax_item_id': 'tenant-ref:sales_tax_items',
  'transaction_tax_lines.agency_id': 'tenant-ref:sales_tax_agencies',
  'transaction_tax_lines.tax_code_id': 'tenant-ref:sales_tax_codes',
  'transaction_tax_lines.invoice_id': 'tenant-ref:transactions',
  'transaction_tax_lines.application_id': 'tenant-ref:payment_applications',
  'sales_tax_payment_lines.company_id': 'tenant-ref:companies',
  'sales_tax_payment_lines.transaction_id': 'tenant-ref:transactions',
  'sales_tax_payment_lines.tax_item_id': 'tenant-ref:sales_tax_items',
  'sales_tax_payment_lines.agency_id': 'tenant-ref:sales_tax_agencies',
  'sales_tax_payment_lines.account_id': 'tenant-ref:accounts',
  // Pay Sales Tax (U-150, migration 0254).
  'sales_tax_payments.transaction_id': 'tenant-ref:transactions',
  'sales_tax_payments.company_id': 'tenant-ref:companies',
  'sales_tax_payments.agency_id': 'tenant-ref:sales_tax_agencies',
  // Mark paid through runs (U-150, migration 0254).
  'sales_tax_payment_lines.run_id': 'tenant-ref:sales_tax_mark_paid_runs',
  'sales_tax_mark_paid_runs.company_id': 'tenant-ref:companies',
  'sales_tax_mark_paid_runs.agency_id': 'tenant-ref:sales_tax_agencies',
  'sales_tax_mark_paid_runs.created_by': 'identity',
  'sales_tax_mark_paid_runs.undone_by': 'identity',
  // Exemption certificates (U-151, migration 0255).
  'contact_tax_exemptions.company_id': 'tenant-ref:companies',
  'contact_tax_exemptions.contact_id': 'tenant-ref:contacts',
  'contact_tax_exemptions.attachment_id': 'tenant-ref:attachments',
  // Bad-debt recoveries (U-154, migration 0256).
  'write_off_recoveries.company_id': 'tenant-ref:companies',
  'write_off_recoveries.application_id': 'tenant-ref:payment_applications',
  'write_off_recoveries.invoice_id': 'tenant-ref:transactions',
  'write_off_recoveries.recovery_txn_id': 'tenant-ref:transactions',
  'findings.company_id': 'tenant-ref:companies',
  'findings.transaction_id': 'tenant-ref:transactions',
  'findings.vendor_id': 'tenant-ref:contacts',
  'findings.assigned_to': 'identity',
  'firm_tax_codes.created_by': 'identity',
  'fs_cash_flow_overrides.account_id': 'tenant-ref:accounts',
  'fs_cash_flow_overrides.grouping_id': 'tenant-ref:tb_groupings',
  'fs_cash_flow_overrides.updated_by': 'identity',
  'fs_company_layouts.source_template_id': 'mixed-ref:fs_layout_templates',
  'fs_company_layouts.source_style_preset_id': 'mixed-ref:fs_style_presets',
  'fs_company_layouts.created_by': 'identity',
  'fs_company_layouts.updated_by': 'identity',
  'fs_firm_profiles.firm_id': 'excluded-ref:firms',
  'fs_firm_profiles.updated_by': 'identity',
  'fs_layout_templates.firm_id': 'excluded-ref:firms',
  'fs_layout_templates.created_by': 'identity',
  'fs_report_letters.firm_id': 'excluded-ref:firms',
  'fs_report_letters.source_report_letter_id': 'global-ref:report_letters',
  'fs_report_letters.created_by': 'identity',
  'fs_report_versions.finalized_by': 'identity',
  'fs_report_versions.reopened_by': 'identity',
  'fs_report_versions.published_instance_id': 'tenant-ref:report_instances',
  'fs_report_versions.published_by': 'identity',
  'fs_reports.tag_id': 'tenant-ref:tags',
  'fs_reports.current_version_id': 'tenant-ref:fs_report_versions',
  'fs_reports.created_by': 'identity',
  'fs_reports.updated_by': 'identity',
  'fs_style_presets.firm_id': 'excluded-ref:firms',
  'fs_style_presets.created_by': 'identity',
  // U-261 (0282): Bulk Import batches and what they created.
  'import_batches.company_id': 'tenant-ref:companies',
  'import_batches.created_by': 'identity',
  'import_batches.committed_by': 'identity',
  'import_batches.undone_by': 'identity',
  'import_batches.verified_by': 'identity',
  'import_sessions.batch_id': 'tenant-ref:import_batches',
  'import_rows.session_id': 'tenant-ref:import_sessions',
  'accounts.import_batch_id': 'tenant-ref:import_batches',
  'contacts.import_batch_id': 'tenant-ref:import_batches',
  'items.import_batch_id': 'tenant-ref:import_batches',
  'tags.import_batch_id': 'tenant-ref:import_batches',
  'tag_groups.import_batch_id': 'tenant-ref:import_batches',
  'transactions.import_batch_id': 'tenant-ref:import_batches',
  'import_sessions.company_id': 'tenant-ref:companies',
  // U-275 (0298): the external id map; entity_id names the table in entity_kind (as attachments.attachable_id).
  'import_external_ids.company_id': 'tenant-ref:companies',
  'import_external_ids.entity_id': 'polymorphic',
  'import_external_ids.import_batch_id': 'tenant-ref:import_batches',
  'import_sessions.created_by': 'identity',
  'invoice_templates.company_id': 'tenant-ref:companies',
  // The invoice layout an invoice prints with (U-130, migration 0246; NULL =
  // the company default). invoice_templates.line_columns holds no ids.
  // invoice_templates.design (U-340, migration 0306) names custom field
  // definitions by id (customFieldId); the id map rewrites every uuid it
  // knows inside the row, jsonb included (roundtrip-layouts.test.ts). A
  // sales receipt or credit memo names its layout in the same column.
  'transactions.invoice_layout_id': 'tenant-ref:invoice_templates',
  // The layout a client's new invoices start on (U-130; NULL = company default).
  'contacts.default_invoice_layout_id': 'tenant-ref:invoice_templates',
  'items.income_account_id': 'tenant-ref:accounts',
  'items.company_id': 'tenant-ref:companies',
  // Inventory parts and the purchase side (U-39b, migration 0258).
  'items.expense_account_id': 'tenant-ref:accounts',
  'items.asset_account_id': 'tenant-ref:accounts',
  'items.cogs_account_id': 'tenant-ref:accounts',
  'items.preferred_vendor_id': 'tenant-ref:contacts',
  'je_template_lines.template_id': 'tenant-ref:je_templates',
  'je_template_lines.account_id': 'tenant-ref:accounts',
  'je_template_lines.tag_id': 'tenant-ref:tags',
  'je_templates.company_id': 'tenant-ref:companies',
  'je_templates.default_tag_id': 'tenant-ref:tags',
  'journal_lines.transaction_id': 'tenant-ref:transactions',
  'journal_lines.account_id': 'tenant-ref:accounts',
  'journal_lines.item_id': 'tenant-ref:items',
  'journal_lines.company_id': 'tenant-ref:companies',
  'journal_lines.contact_id': 'tenant-ref:contacts',
  'journal_lines.source_transaction_id': 'tenant-ref:transactions',
  // An invoice's billable cost / markup line: the cost line it bills (U-128).
  'journal_lines.billable_source_line_id': 'tenant-ref:journal_lines',
  'mcp_request_log.user_id': 'identity',
  'mcp_request_log.api_key_id': 'excluded-ref:api_keys',
  'mcp_request_log.oauth_client_id': 'excluded-ref:oauth_clients',
  'mcp_request_log.company_id': 'tenant-ref:companies',
  // AI connection settings, connections and Activity (U-300, U-302; travel
  // since mcp-backup-v1, Q-SECe). mcp_settings.company_id and
  // mcp_connections.id are primary keys (remapped as pks). A connection id is
  // its agent user's id; agent users always get a new identity on import
  // (identity.ts), so the two stay equal.
  'mcp_settings.updated_by': 'identity',
  'mcp_connections.company_id': 'tenant-ref:companies',
  'mcp_actions.company_id': 'tenant-ref:companies',
  'mcp_actions.connection_id': 'identity',
  'mcp_actions.account_ids': 'tenant-ref:accounts',
  // The records a proposal names (its paths and bodies): any table.
  'mcp_actions.ref_ids': 'polymorphic',
  'mcp_actions.claimed_by': 'identity',
  'mcp_actions.accepted_by': 'identity',
  'mcp_action_steps.entity_ids': 'polymorphic',
  // The nil uuid for a step that recorded no entity (never remapped).
  'mcp_action_reversals.entity_id': 'polymorphic',
  'mcp_action_reversals.reversed_by': 'identity',
  // Price levels (U-40, migration 0243).
  'price_levels.company_id': 'tenant-ref:companies',
  'price_level_items.price_level_id': 'tenant-ref:price_levels',
  'price_level_items.item_id': 'tenant-ref:items',
  // U-339 (item-groups-v1, migration 0307): a group item's members.
  'item_group_members.group_item_id': 'tenant-ref:items',
  'item_group_members.member_item_id': 'tenant-ref:items',
  // custom-fields-v1 (migration 0305). The values (contacts, items and journal_lines custom_values) are jsonb
  // keyed by custom_fields ids; the id map rewrites every uuid it knows, keys included (roundtrip-custom-fields.test.ts).
  'custom_fields.company_id': 'tenant-ref:companies',
  // projects-v1 (U-35, migration 0308). customer_id, project_type_id and the project_id columns are RESTRICT FKs;
  // the id map rewrites them like any tenant ref. An archive with projects is refused whole by an engine
  // without U-35 (unknown table: ARCHIVE_TOO_NEW); one made before U-35 restores with NULL project columns.
  'project_types.company_id': 'tenant-ref:companies',
  'projects.company_id': 'tenant-ref:companies',
  'projects.customer_id': 'tenant-ref:contacts',
  'projects.project_type_id': 'tenant-ref:project_types',
  'projects.import_batch_id': 'tenant-ref:import_batches',
  'transactions.project_id': 'tenant-ref:projects',
  'journal_lines.project_id': 'tenant-ref:projects',
  'template_transaction_lines.project_id': 'tenant-ref:projects',
  'payment_applications.payment_id': 'tenant-ref:transactions',
  'payment_applications.invoice_id': 'tenant-ref:transactions',
  'payment_applications.company_id': 'tenant-ref:companies',
  // The bounce that took the application back (U-132, migration 0247).
  'payment_applications.reversed_by_txn_id': 'tenant-ref:transactions',
  // Write-offs, discounts and credits applied later (U-133, U-134, migration 0248).
  'payment_applications.write_off_account_id': 'tenant-ref:accounts',
  'payment_applications.discount_account_id': 'tenant-ref:accounts',
  'payment_applications.applied_in_txn_id': 'tenant-ref:transactions',
  'payroll_account_mapping.company_id': 'tenant-ref:companies',
  'payroll_account_mapping.account_id': 'tenant-ref:accounts',
  'payroll_check_register_rows.session_id': 'tenant-ref:payroll_import_sessions',
  'payroll_check_register_rows.transaction_id': 'tenant-ref:transactions',
  'payroll_description_account_map.company_id': 'tenant-ref:companies',
  'payroll_description_account_map.account_id': 'tenant-ref:accounts',
  'payroll_description_account_map.tag_id': 'tenant-ref:tags',
  'payroll_import_column_mappings.session_id': 'tenant-ref:payroll_import_sessions',
  'payroll_import_errors.session_id': 'tenant-ref:payroll_import_sessions',
  'payroll_import_rows.session_id': 'tenant-ref:payroll_import_sessions',
  'payroll_import_sessions.company_id': 'tenant-ref:companies',
  'payroll_import_sessions.template_id': 'mixed-ref:payroll_provider_templates',
  'payroll_import_sessions.journal_entry_id': 'tenant-ref:transactions',
  'payroll_import_sessions.created_by': 'identity',
  'portal_question_attachments.uploaded_by': 'polymorphic',
  'portal_question_messages.sender_id': 'polymorphic',
  'portal_question_templates.created_by': 'identity',
  'portal_questions.transaction_id': 'tenant-ref:transactions',
  'portal_questions.split_line_id': 'tenant-ref:journal_lines',
  'portal_questions.created_by': 'identity',
  'portal_receipts.uploaded_by': 'polymorphic',
  'portal_receipts.matched_transaction_id': 'tenant-ref:transactions',
  'preview_sessions.user_id': 'identity',
  'reconciliation_lines.reconciliation_id': 'tenant-ref:reconciliations',
  'reconciliation_lines.journal_line_id': 'tenant-ref:journal_lines',
  'reconciliation_signoffs.user_id': 'identity',
  'reconciliation_signoffs.invalidated_by': 'identity',
  'reconciliations.account_id': 'tenant-ref:accounts',
  'reconciliations.completed_by': 'identity',
  'reconciliations.company_id': 'tenant-ref:companies',
  'reconciliations.service_charge_account_id': 'tenant-ref:accounts',
  'reconciliations.service_charge_txn_id': 'tenant-ref:transactions',
  'reconciliations.interest_account_id': 'tenant-ref:accounts',
  'reconciliations.interest_txn_id': 'tenant-ref:transactions',
  'recurring_schedules.template_transaction_id': 'tenant-ref:transactions',
  'recurring_schedules.company_id': 'tenant-ref:companies',
  'reminder_sends.question_id': 'tenant-ref:portal_questions',
  'report_ai_summaries.prompt_template_id': 'global-ref:ai_prompt_templates',
  'report_ai_summaries.edited_by': 'identity',
  'report_comments.author_id': 'identity',
  'report_definitions.created_by': 'identity',
  'report_definitions.updated_by': 'identity',
  'report_instances.created_by': 'identity',
  'report_instances.fs_report_version_id': 'tenant-ref:fs_report_versions',
  'report_pack_runs.requested_by': 'identity',
  'report_packs.default_tag_id': 'tenant-ref:tags',
  'report_packs.created_by': 'identity',
  'report_templates.created_by': 'identity',
  'rule_exception_dismissals.transaction_id': 'tenant-ref:transactions',
  'rule_exception_dismissals.rule_id': 'tenant-ref:bank_rules',
  'rule_exception_dismissals.dismissed_by': 'identity',
  'rule_suggestion_dismissals.account_id': 'tenant-ref:accounts',
  'rule_suggestion_dismissals.dismissed_by': 'identity',
  'saved_report_filters.company_id': 'tenant-ref:companies',
  'spoiled_check_numbers.company_id': 'tenant-ref:companies',
  'spoiled_check_numbers.bank_account_id': 'tenant-ref:accounts',
  'spoiled_check_numbers.transaction_id': 'tenant-ref:transactions',
  'spoiled_check_numbers.spoiled_by': 'identity',
  'statement_gap_dismissals.dismissed_by': 'identity',
  'suggestion_notify_settings.updated_by': 'identity',
  'tag_activity_map.company_id': 'tenant-ref:companies',
  'tag_activity_map.tag_id': 'tenant-ref:tags',
  'tag_groups.company_id': 'tenant-ref:companies',
  'tags.group_id': 'tenant-ref:tag_groups',
  'tags.company_id': 'tenant-ref:companies',
  'tax_est_account_treatment_splits.company_id': 'tenant-ref:companies',
  'tax_est_account_treatments.company_id': 'tenant-ref:companies',
  'tax_est_account_treatments.updated_by': 'identity',
  'tax_est_entity_settings.company_id': 'tenant-ref:companies',
  'tax_est_entity_settings.updated_by': 'identity',
  'tax_est_entity_year_inputs.company_id': 'tenant-ref:companies',
  'tax_est_entity_year_inputs.updated_by': 'identity',
  'tax_est_portal_contact_options.updated_by': 'identity',
  'tax_est_transaction_flags.updated_by': 'identity',
  'tb_aje_sequences.company_id': 'tenant-ref:companies',
  'tb_exports.company_id': 'tenant-ref:companies',
  'tb_exports.created_by': 'identity',
  'tb_grouping_accounts.company_id': 'tenant-ref:companies',
  'tb_grouping_accounts.account_id': 'tenant-ref:accounts',
  'tb_groupings.company_id': 'tenant-ref:companies',
  'tb_groupings.parent_id': 'tenant-ref:tb_groupings',
  'tb_leadsheet_signoffs.company_id': 'tenant-ref:companies',
  'tb_leadsheet_signoffs.user_id': 'identity',
  'tb_notes.company_id': 'tenant-ref:companies',
  'tb_notes.account_id': 'tenant-ref:accounts',
  'tb_notes.author_id': 'identity',
  'tb_notes.resolved_by': 'identity',
  'tb_row_attachments.company_id': 'tenant-ref:companies',
  'tb_row_attachments.account_id': 'tenant-ref:accounts',
  'tb_row_attachments.created_by': 'identity',
  'tb_status.company_id': 'tenant-ref:companies',
  'tb_status.completed_by': 'identity',
  'tb_tax_entries.company_id': 'tenant-ref:companies',
  'tb_tax_entries.created_by': 'identity',
  'tb_tax_entry_lines.account_id': 'tenant-ref:accounts',
  'tb_tickmark_applications.company_id': 'tenant-ref:companies',
  'tb_tickmark_applications.account_id': 'tenant-ref:accounts',
  'tb_tickmark_applications.applied_by': 'identity',
  // U-284: the id a company's rows use for a person who travelled as a name only.
  'transfer_user_names.user_id': 'identity',
  'template_groups.company_id': 'tenant-ref:companies',
  'template_occurrences.company_id': 'tenant-ref:companies',
  'template_occurrences.created_by': 'identity',
  'template_occurrences.run_id': 'opaque',
  'template_occurrences.schedule_id': 'tenant-ref:recurring_schedules',
  'template_occurrences.transaction_id': 'tenant-ref:transactions',
  'template_transaction_lines.account_id': 'tenant-ref:accounts',
  'template_transaction_lines.company_id': 'tenant-ref:companies',
  'template_transaction_lines.contact_id': 'tenant-ref:contacts',
  'template_transaction_lines.daily_sales_line_id': 'tenant-ref:daily_sales_template_lines',
  'template_transaction_lines.tag_id': 'tenant-ref:tags',
  'template_transaction_tags.tag_id': 'tenant-ref:tags',
  'template_transactions.account_id': 'tenant-ref:accounts',
  'template_transactions.cash_back_account_id': 'tenant-ref:accounts',
  'template_transactions.company_id': 'tenant-ref:companies',
  'template_transactions.contact_id': 'tenant-ref:contacts',
  'template_transactions.created_by': 'identity',
  'template_transactions.daily_sales_template_id': 'tenant-ref:daily_sales_templates',
  'template_transactions.source_transaction_id': 'tenant-ref:transactions',
  'template_transactions.to_account_id': 'tenant-ref:accounts',
  'template_transactions.updated_by': 'identity',
  'transaction_classification_state.company_id': 'tenant-ref:companies',
  'transaction_classification_state.transaction_id': 'tenant-ref:transactions',
  'transaction_classification_state.suggested_account_id': 'tenant-ref:accounts',
  'transaction_classification_state.suggested_vendor_id': 'tenant-ref:contacts',
  'transaction_classification_state.matched_bank_rule_id': 'tenant-ref:bank_rules',
  'transaction_tags.transaction_id': 'tenant-ref:transactions',
  'transaction_tags.tag_id': 'tenant-ref:tags',
  'transaction_tags.company_id': 'tenant-ref:companies',
  'transactions.contact_id': 'tenant-ref:contacts',
  'transactions.recurring_schedule_id': 'tenant-ref:recurring_schedules',
  'transactions.source_estimate_id': 'tenant-ref:transactions',
  'transactions.applied_to_invoice_id': 'tenant-ref:transactions',
  'transactions.reverses_transaction_id': 'tenant-ref:transactions',
  // Posted as part of another transaction (U-132, migration 0247).
  'transactions.source_txn_id': 'tenant-ref:transactions',
  // A refund of a payment's credit (U-133, migration 0248).
  'transactions.source_payment_id': 'tenant-ref:transactions',
  // A draw on a held customer deposit (U-135, migration 0249).
  'transactions.from_deposit_id': 'tenant-ref:transactions',
  'transactions.print_batch_id': 'tenant-ref:check_runs',
  'transactions.company_id': 'tenant-ref:companies',
  'transactions.print_signature_id': 'tenant-ref:check_signatures',
  'user_permissions.user_id': 'identity',
  'user_tenant_access.user_id': 'identity',
  'vendor_1099_account_mappings.created_by': 'identity',
  'vendor_1099_profile.w9_document_id': 'tenant-ref:attachments',
  'vendor_1099_profile.excluded_by': 'identity',
  'vendor_credit_applications.company_id': 'tenant-ref:companies',
  'vendor_credit_applications.payment_id': 'tenant-ref:transactions',
  'vendor_credit_applications.credit_id': 'tenant-ref:transactions',
  'vendor_credit_applications.bill_id': 'tenant-ref:transactions',
  'vendor_layout_templates.created_by': 'identity',
  'w9_requests.w9_document_id': 'tenant-ref:attachments',
  'w9_requests.created_by': 'identity',
};

/**
 * Rule 3. Unique indexes on archived tables that include no remapped column
 * (tenant_id, the table's own pk, or a column that references a remapped
 * table) must say what happens to the column on import.
 */
export const UNIQUE_INDEX_RULES: Record<string, UniqueIndexRule> = {
  'transactions.public_token': 'null',
  'report_instances.share_token': 'null',
  'tenants.slug': 'regenerate',
  'tenants.is_workspace': 'force-false',
};

/** Rule 5. Every column on an archived or identity table whose name matches SECRET_COLUMN_RE. */
export const SECRET_COLUMN_RE = /(secret|token|password|pass$|passwd|passphrase|api_?key|encrypted|hash|otp|refresh|credential)/i;

export const SECRET_COLUMNS: Record<string, SecretColumnRule> = {
  'ai_jobs.input_tokens': { action: 'keep', reason: 'LLM token count, not a credential' },
  'ai_jobs.output_tokens': { action: 'keep', reason: 'LLM token count, not a credential' },
  'ai_usage_log.input_tokens': { action: 'keep', reason: 'LLM token count, not a credential' },
  'ai_usage_log.output_tokens': { action: 'keep', reason: 'LLM token count, not a credential' },
  'chat_messages.input_tokens': { action: 'keep', reason: 'LLM token count, not a credential' },
  'chat_messages.output_tokens': { action: 'keep', reason: 'LLM token count, not a credential' },
  'bank_connection_identities.account_key_hash': { action: 'keep', reason: 'HMAC of a bank file\'s account id under the company link key (U-06, Q-P25u), not a credential; auto-links the next bank file import' },
  'bank_link_keys.key_encrypted': {
    action: 'reencrypt',
    reason: 'company bank-file link key (Q-P25u): travels with the company so a restored company auto-links its bank files; encrypted again under the importing install key',
  },
  'bank_connections.access_token_encrypted': { action: 'redact', reason: 'bank feed provider access token (the connection record itself is business data)' },
  'companies.smtp_pass': { action: 'redact', reason: 'SMTP password (owner re-enters it after a restore)' },
  'companies.closing_password_hash': { action: 'redact', reason: 'closing-date password hash (owner sets it again after a restore; closed periods stay locked by the closing date)' },
  'companies.remote_backup_passphrase_hash': { action: 'redact', reason: 'appliance remote-backup passphrase hash' },
  'companies.stripe_secret_key_encrypted': { action: 'redact', reason: 'Stripe secret key' },
  'companies.stripe_webhook_secret_encrypted': { action: 'redact', reason: 'Stripe webhook secret' },
  'extraction_jobs.file_hash': { action: 'keep', reason: 'content hash of the uploaded document' },
  'fs_report_versions.numbers_hash': { action: 'keep', reason: 'content hash of the report numbers' },
  'import_sessions.file_hash': { action: 'keep', reason: 'content hash of the imported file' },
  'import_sessions.row_hash': { action: 'keep', reason: 'content hash of the parsed rows (re-import refusal, U-263)' },
  'mcp_request_log.api_key_id': { action: 'keep', reason: 'row id of an API key (nulled as an excluded reference), not a credential' },
  'payroll_import_sessions.file_hash': { action: 'keep', reason: 'content hash of the payroll file' },
  'report_instances.share_token': { action: 'redact', reason: 'public share-link token (also nulled by UNIQUE_INDEX_RULES)' },
  'transactions.public_token': { action: 'redact', reason: 'public invoice-link token (also nulled by UNIQUE_INDEX_RULES)' },
  'users.password_hash': { action: 'keep', reason: 'owner decisions 3 and Q-234: every user travels with their hash, whoever exports, so all users sign in after a restore; the archive is passphrase-encrypted' },
  'users.tfa_totp_secret_encrypted': { action: 'redact', reason: 'TFA secret; not in the users projection' },
  'users.tfa_totp_verified': { action: 'redact', reason: 'TFA state; not in the users projection' },
  'users.tfa_recovery_codes_encrypted': { action: 'redact', reason: 'TFA recovery codes; not in the users projection' },
  'users.tfa_totp_last_step': { action: 'redact', reason: 'TFA replay guard; not in the users projection' },
  'users.recovery_key_hash': { action: 'redact', reason: 'desktop recovery key hash (U-23); never leaves the install; not in the users projection' },
  'users.password_change_required': { action: 'redact', reason: 'desktop must-change flag (U-230); not in the users projection, imported users default to false' },
  'vendor_1099_profile.tin_encrypted': {
    action: 'reencrypt',
    reason: 'vendor TIN: decrypted on export, carried inside the encrypted archive, encrypted again under the importing install key (M5)',
  },
  'w9_requests.magic_link_token_hash': { action: 'redact', reason: 'public W-9 link token', replacement: "repeat('0', 64)" },
};

/** Rule 5b. jsonb/json columns on archived or identity tables whose name matches JSON_CONFIG_RE. */
// `definition` covers report_definitions.definition_json (U-118).
export const JSON_CONFIG_RE = /(config|settings|credential|options|definition)/i;

export const JSON_CONFIG_COLUMNS: Record<string, JsonConfigClass> = {
  'bank_feed_items.splits_config': 'contains-ids',
  // Also holds bank routing and account numbers: kept because check printing
  // needs them after a restore; the passphrase covers the archive (security review).
  'companies.check_settings': 'contains-ids',
  'companies.remote_backup_config': 'secret',
  // Intake folders (U-93): folder ids are client UUIDs, not entity ids, so
  // nothing to remap. Paths travel in the archive unless the export sets
  // omitIntakeSettings (OMITTABLE_COLUMNS).
  'companies.intake_settings': 'plain',
  'fs_report_versions.settings_json': 'plain',
  'import_sessions.options': 'plain',
  // U-261: accountMap and classMap name account and tag ids.
  'import_batches.options': 'contains-ids',
  // Saved report definitions (U-118): ids only at fixed option paths
  // (options.filters.{accountIds,contactIds,tagIds,itemIds},
  // options.tagSplit.tagGroupId, options.columnTagGroupId, options.budgetId).
  'report_definitions.definition_json': 'contains-ids',
  // Holds tagId, accountId, taxpayerId, fsReportId and (report-packs-memorized-v1) definitionId: a report_definitions
  // id, remapped with that table's ids like every uuid the id map knows (roundtrip-report-packs-memorized.test.ts).
  'report_pack_items.options_json': 'contains-ids',
  'tenants.report_settings': 'contains-ids',
  'tenants.practice_settings': 'plain',
  'tenants.share_settings': 'plain',
};

/**
 * Columns an export may leave out on request (U-93): the archive row carries
 * `replacement` (the column default, a SQL literal cast to the column type)
 * instead of the value, so the import stores the default. The content
 * digest is computed over the archive projection, so it covers the value as
 * written, and the manifest lists the column under `omitted`.
 */
export const OMITTABLE_COLUMNS: Record<string, { option: 'omitIntakeSettings' | 'transfer'; replacement: string }> = {
  'companies.intake_settings': {
    option: 'omitIntakeSettings',
    replacement: `'${INTAKE_SETTINGS_DEFAULT_JSON}'`,
  },
  // Transfer files (U-284, Q-P32h, Q-P32t). `replacement` is SQL over the row
  // alias `a` (and the tenant id $1): nulled user references (real FKs into
  // users, which a transfer never carries) and references into tables a
  // transfer leaves out, the owner's mail-server login, the bank numbers in
  // the check settings, and the audit row images with the install's user
  // emails replaced by names and `email` keys of user rows removed.
  'companies.ai_disclosure_accepted_by': { option: 'transfer', replacement: 'NULL' },
  'portal_settings_per_company.bill_pay_notify_user_id': { option: 'transfer', replacement: 'NULL' },
  'transactions.print_signature_id': { option: 'transfer', replacement: 'NULL' },
  'companies.smtp_host': { option: 'transfer', replacement: 'NULL' },
  'companies.smtp_user': { option: 'transfer', replacement: 'NULL' },
  // Simple Mode (U-343, Q-ADD13b): the accountant always gets the full
  // company, so a transfer carries it off; a transfer file with it on is
  // ARCHIVE_CORRUPT (assertTransferOmissionsHold). Backups keep it.
  'companies.simple_mode': { option: 'transfer', replacement: 'false' },
  'companies.check_settings': {
    option: 'transfer',
    replacement: `(CASE WHEN jsonb_typeof(a."check_settings"::jsonb) = 'object'
      THEN a."check_settings"::jsonb || '{"routingNumber": "", "accountNumber": "", "fractionalRouting": ""}'::jsonb
      ELSE a."check_settings"::jsonb END)`,
  },
  'audit_log.before_data': { option: 'transfer', replacement: transferAuditImageSql('before_data') },
  'audit_log.after_data': { option: 'transfer', replacement: transferAuditImageSql('after_data') },
};

/**
 * The exporting install's people, lower-case email -> display name, for the
 * transfer scrub: users homed in the tenant, with access to it, or named by
 * its audit rows (one scalar subquery per cursor; binds $1).
 */
export function transferEmailNamesSql(): string {
  return `(SELECT COALESCE(jsonb_object_agg(lower(u.email), COALESCE(NULLIF(btrim(u.display_name), ''), 'ClientLedger user')), '{}'::jsonb)
  FROM users u WHERE u.email IS NOT NULL AND btrim(u.email) <> '' AND (u.tenant_id = $1
    OR u.id IN (SELECT x.user_id FROM user_tenant_access x WHERE x.tenant_id = $1)
    OR u.id IN (SELECT l.user_id FROM audit_log l WHERE l.tenant_id = $1 AND l.user_id IS NOT NULL)))`;
}

/** A transfer's audit image: secret keys stripped (as every export), then emails scrubbed (U-284, Q-P32t). */
function transferAuditImageSql(column: string): string {
  return `mybooks_transfer_scrub(mybooks_strip_secret_keys(a."${column}"::jsonb, '${SECRET_KEY_PATTERN}'), ${transferEmailNamesSql()},
    a."entity_type" IN ('user', 'users', 'user_access'))`;
}

/** Export options that leave whole tables or some rows out (U-92; `transfer`, U-284). */
export type OmitOption = 'omitDocumentDrafts' | 'transfer';

/**
 * Tables an export may leave out on request (U-92, M6): the archive carries
 * the table with no rows (its part is written, so the import and the
 * content digest see an empty table), and the manifest lists the table
 * under `omitted`. The learned vendor layouts stay on the computer that
 * made them: a transfer file to the accountant does not carry them. An
 * import refuses an archive that has rows in a table its manifest lists as
 * omitted.
 */
export const OMITTABLE_TABLES: Record<string, { option: OmitOption }> = {
  vendor_layout_templates: { option: 'omitDocumentDrafts' },
  // Transfer files (U-284): signature images and their grants (Q-P32h), the
  // bank-file link key, AI chat history and MCP request logs (Q-P32t).
  check_signatures: { option: 'transfer' },
  check_signature_users: { option: 'transfer' },
  bank_link_keys: { option: 'transfer' },
  chat_conversations: { option: 'transfer' },
  chat_messages: { option: 'transfer' },
  mcp_request_log: { option: 'transfer' },
  // AI connection settings, connections and Activity (mcp-backup-v1, Q-SECe):
  // a backup carries them; a transfer file carries no users, so no agent can
  // arrive, and the accountant's company starts with AI connections off.
  mcp_settings: { option: 'transfer' },
  mcp_connections: { option: 'transfer' },
  mcp_actions: { option: 'transfer' },
  mcp_action_steps: { option: 'transfer' },
  mcp_action_reversals: { option: 'transfer' },
};

/**
 * Rows an export may leave out on request (U-92, M6): `keep` is a SQL
 * predicate over the table's alias that the exported rows must satisfy.
 * Rows filtered out carry no file either (files are collected from the
 * exported rows). The manifest lists `label` under `omitted` and the
 * number of rows left out under `omittedRows`.
 *
 * `keepReferenced`: a row that an exported row of another archived table
 * references (a foreign key, or a `tenant-ref` soft reference) is kept even
 * when `keep` is false, so the archive never carries a reference to a row
 * it left out (U-92 review L-7: a live draft's file that a bill capture or
 * a trial-balance row attachment also uses).
 */
export const OMITTABLE_ROW_FILTERS: Record<string, { option: OmitOption; label: string; keep: (alias: string) => string; keepReferenced?: boolean }> = {
  // Unconverted (new, ready, failed, discarded) drafts; a converted draft
  // travels with its transaction (D4).
  document_drafts: {
    option: 'omitDocumentDrafts',
    label: 'document_drafts:unconverted',
    keep: (a) => `${a}.status = 'converted'`,
  },
  // The files of live (new, ready, failed) drafts; a converted draft's file
  // travels with its transaction.
  attachments: {
    option: 'omitDocumentDrafts',
    label: 'attachments:live-document-drafts',
    keep: (a) => `NOT EXISTS (SELECT 1 FROM document_drafts dd WHERE dd.tenant_id = ${a}.tenant_id AND dd.attachment_id = ${a}.id AND dd.status IN ('new', 'ready', 'failed'))`,
    keepReferenced: true,
  },
  // The audit rows of the drafts and layouts left out: every layout row,
  // and a draft's rows unless the draft travels (converted).
  audit_log: {
    option: 'omitDocumentDrafts',
    label: 'audit_log:document-drafts',
    keep: (a) => `NOT (${a}.entity_type = 'vendor_layout_template' OR (${a}.entity_type = 'document_draft' AND NOT EXISTS (
      SELECT 1 FROM document_drafts dd WHERE dd.tenant_id = ${a}.tenant_id AND dd.id = ${a}.entity_id AND dd.status = 'converted')))`,
  },
};
/**
 * Rule 5c (H3). Row-shaped json payloads: the audit log's before/after
 * images carry whole rows, credentials included (companies.smtp_pass, a
 * Stripe key, a password hash). On export every secret-looking key
 * (utils/secret-keys.ts, snake_case and camelCase) is stripped at every
 * depth by the SQL function mybooks_strip_secret_keys (migration 0218);
 * middleware/audit.ts strips the same keys when it writes, so the content
 * digest agrees on both sides. Any json column matching STRIPPED_JSON_RE
 * must be listed here (fail closed).
 */
export const STRIPPED_JSON_RE = /(^|_)(before|after)_data$/;

export const STRIPPED_JSON_COLUMNS: Record<string, string> = {
  'audit_log.before_data': 'secret-looking keys stripped from the audited row image (utils/secret-keys.ts)',
  'audit_log.after_data': 'secret-looking keys stripped from the audited row image (utils/secret-keys.ts)',
};

/**
 * The identity-section projection of an identity table (`tenants`,
 * `user_tenant_access`) over alias `alias`: every live column except
 * `exclude`, with the same secret and json-config redaction the archived
 * tables get, so a credential column added to an identity table later is
 * redacted (or fails the plan) instead of travelling.
 */
export function identityProjectionSql(plan: PortabilityPlan, table: string, alias: string, exclude: readonly string[] = []): string {
  const live = plan.live.tables.get(table);
  if (!live) throw new PortabilityPlanError('UNKNOWN_TABLE', table);
  return live.columns
    .filter((c) => !c.generated && !exclude.includes(c.name))
    .map((c) => {
      const k = key(table, c.name);
      const sec = SECRET_COLUMNS[k];
      if (sec?.action === 'redact') return `${sec.replacement ?? 'NULL'}::${c.type} AS "${c.name}"`;
      if (sec?.action === 'reencrypt') return `NULL::${c.type} AS "${c.name}"`;
      if (JSON_CONFIG_COLUMNS[k] === 'secret') return `NULL::${c.type} AS "${c.name}"`;
      return `${alias}."${c.name}"`;
    })
    .join(', ');
}

/** The SQL expression that strips secret keys from a json column of alias `a` (H3). */
export function stripSecretKeysSql(column: string, type: string): string {
  return `mybooks_strip_secret_keys(a."${column}"::jsonb, '${SECRET_KEY_PATTERN}')::${type} AS "${column}"`;
}

/** Rule 7. Columns matching FILE_COLUMN_RE on archived or identity tables, plus explicit extras. */
export const FILE_COLUMN_RE = /(file_path|storage_key|transient_key|_url|_path)$/;

export const FILE_COLUMNS: Record<string, FileColumnRule> = {
  'attachments.storage_key': { resolver: 'provider-key', domain: 'attachments', fallbackPathColumn: 'file_path', sizeColumn: 'file_size' },
  'attachments.file_path': { resolver: 'provider-path-mirror', mirrorOf: 'storage_key' },
  'attachments.local_cache_path': { resolver: 'null' },
  // Cloud-provider file id of the attachment (does not match the regex; listed explicitly).
  'attachments.provider_file_id': { resolver: 'null' },
  'check_signatures.file_path': { resolver: 'upload-encrypted', sha256Column: 'sha256' },
  'companies.logo_url': { resolver: 'logo-url' },
  'extraction_jobs.storage_key': { resolver: 'provider-key', domain: 'documents' },
  // Rendered page images (does not match the regex; listed explicitly, see backup-file-registry.ts).
  'extraction_pages.image_ref': { resolver: 'provider-key', domain: 'documents' },
  'fs_report_versions.pdf_storage_key': { resolver: 'provider-key', domain: 'reports' },
  'invoice_templates.logo_url': { resolver: 'logo-url' },
  'payroll_import_sessions.file_path': { resolver: 'upload-relative' },
  'payroll_import_sessions.companion_file_path': { resolver: 'upload-relative' },
  'portal_question_attachments.storage_key': { resolver: 'provider-key', domain: 'question-attachments' },
  'portal_receipts.storage_key': { resolver: 'provider-key', domain: 'receipts' },
  'portal_settings_per_practice.branding_logo_url': { resolver: 'logo-url' },
  'report_instances.pdf_url': { resolver: 'provider-key', domain: 'reports' },
  'report_pack_runs.transient_key': { resolver: 'null' },
  'tb_exports.storage_key': { resolver: 'provider-key', domain: 'reports' },
  'vendor_enrichment_cache.source_url': { resolver: 'not-a-file' },
};

/** Rule 8. Every non-internal trigger in the public schema. */
export const TRIGGERS: Record<string, TriggerClass> = {
  'journal_lines.trg_tb_stamp_lines_ins': 'fires-ok',
  'journal_lines.trg_tb_stamp_lines_upd': 'fires-ok',
  'journal_lines.trg_tb_stamp_lines_del': 'delete-side-effect:gl_version_stamps',
  'transactions.trg_tb_stamp_txn_upd': 'fires-ok',
  // U-119 (migration 0277): applications move the ledger stamp; same rules as the journal-line triggers.
  'payment_applications.trg_rb_stamp_payment_applications_ins': 'fires-ok',
  'payment_applications.trg_rb_stamp_payment_applications_upd': 'fires-ok',
  'payment_applications.trg_rb_stamp_payment_applications_del': 'delete-side-effect:gl_version_stamps',
  'bill_payment_applications.trg_rb_stamp_bill_payment_applications_ins': 'fires-ok',
  'bill_payment_applications.trg_rb_stamp_bill_payment_applications_upd': 'fires-ok',
  'bill_payment_applications.trg_rb_stamp_bill_payment_applications_del': 'delete-side-effect:gl_version_stamps',
  'vendor_credit_applications.trg_rb_stamp_vendor_credit_applications_ins': 'fires-ok',
  'vendor_credit_applications.trg_rb_stamp_vendor_credit_applications_upd': 'fires-ok',
  'vendor_credit_applications.trg_rb_stamp_vendor_credit_applications_del': 'delete-side-effect:gl_version_stamps',
  // U-291 (migration 0286): record-stamp triggers. They run only on desktop connections
  // (mybooks.desktop = on) and the archive import turns that off, so restored stamps are the archive's.
  ...Object.fromEntries([
    'transactions', 'accounts', 'contacts', 'items', 'tags', 'tag_groups',
    'companies', 'recurring_schedules', 'invoice_templates', 'permission_templates', 'conditional_rules', 'document_drafts', 'vendor_layout_templates', 'tenants', 'sales_tax_agencies', 'sales_tax_codes', 'sales_tax_items', 'contact_tax_exemptions', 'daily_sales_entries', 'daily_sales_templates', 'je_templates', 'unit_sets', 'price_levels', 'custom_fields', 'projects', 'project_types',
  ].flatMap((t) => [[`${t}.mybooks_stamp`, 'fires-ok'], [`${t}.mybooks_stamp_ins`, 'fires-ok']])) as Record<string, TriggerClass>,
  ...Object.fromEntries([
    'journal_lines', 'transaction_tags', 'payment_applications', 'bill_payment_applications',
    'vendor_credit_applications', 'deposit_lines', 'attachments',
    'daily_sales_entry_values', 'daily_sales_template_lines', 'je_template_lines', 'unit_set_units', 'price_level_items', 'item_group_members',
  ].map((t) => [`${t}.mybooks_stamp_child`, 'fires-ok'])) as Record<string, TriggerClass>,
  // U-294 (migration 0289): change-feed rows, desktop connections only; the archive import turns them off.
  ...Object.fromEntries(['transactions','accounts','contacts','items','tags','tag_groups','companies','recurring_schedules','invoice_templates','permission_templates','conditional_rules','document_drafts','vendor_layout_templates','tenants','sales_tax_agencies','sales_tax_codes','sales_tax_items','contact_tax_exemptions','daily_sales_entries','daily_sales_templates','je_templates','unit_sets','price_levels','custom_fields','projects','project_types'].map((t) => [`${t}.mybooks_feed`, 'delete-side-effect:change_feed'])) as Record<string, TriggerClass>,
  'share_session_audit.share_session_audit_append_only': 'delete-guard:mybooks.share_audit_retention',
  'tax_est_snapshots.trg_tax_est_snapshots_immutable': 'insert-safe',
};

/**
 * Columns that change without a business edit, left out of the fingerprint
 * projection. Shape rule: timestamp/timestamptz, a cache column, or a
 * free-text label; never numeric, date, boolean, status or uuid.
 */
export const VOLATILE_COLUMNS: Record<string, VolatileColumn> = {
  'tenants.name': { producedBy: 'rename (PATCH /api/v1/tenants/:id); P08 restore name swap' },
  'tenants.slug': { producedBy: 'rename (PATCH /api/v1/tenants/:id)' },
  'tenants.updated_at': { producedBy: 'rename (PATCH /api/v1/tenants/:id)' },
  'attachments.local_cache_path': { producedBy: 'attachment download through a cloud provider (cache fill)' },
  'attachments.cache_expires_at': { producedBy: 'attachment download through a cloud provider (cache fill)' },
  'user_tenant_access.last_accessed_at': { producedBy: 'switch-tenant (identity table; not fingerprinted)' },
};

/** Columns outside the tenant's own rows that point at a tenant, and what the delete plan does with them. */
export const CROSS_TENANT_COLUMNS: Record<string, CrossTenantAction> = {
  'backup_runs.tenant_id': 'set-null',
  // U-294: change-feed rows of a tenant go with it (ids only; the feed is install-wide).
  'change_feed.tenant_id': 'delete',
  'share_session_participants.viewer_tenant_id': 'delete',
  'global_rule_submissions.source_tenant_id': 'set-null',
  'tenant_archive_imports.source_tenant_id': 'keep',
};

/**
 * Closed widening set for archive -> live column type changes (S-h). An
 * entry is `table.column: { from, to }`; the plan test rejects any pair
 * that `isAllowedWidening` refuses. Empty until a migration widens a column.
 */
export const TYPE_CHANGES: Record<string, { from: string; to: string; changedIn: number }> = {
  // 0252 (U-148): sales tax rates keep 6 places; unconstrained numeric with a scale CHECK (no table rewrite).
  // changedIn = the schema version after the migration (compat.ts records the non-additive step for the policy).
  'journal_lines.tax_rate': { from: 'numeric(5,4)', to: 'numeric', changedIn: 253 },
  'companies.default_sales_tax_rate': { from: 'numeric(5,4)', to: 'numeric', changedIn: 253 },
};

/** The audit entity type only the tenant-portability code writes. */
export const ARCHIVE_AUDIT_ENTITY_TYPE = 'tenant_archive';

/** `ZERO_COMPANY_UUID` and the nil uuid are never id-map keys. */
export const NEVER_REMAPPED_UUIDS: readonly string[] = [
  '00000000-0000-0000-0000-000000000000',
];

// ── Type widening (S-h) ──────────────────────────────────────────────

function parseNumeric(t: string): { p: number; s: number } | null {
  const m = /^numeric\((\d+),(\d+)\)$/.exec(t.replace(/\s+/g, ''));
  return m ? { p: Number(m[1]), s: Number(m[2]) } : null;
}

function parseVarchar(t: string): number | null {
  const m = /^(?:character varying|varchar)\((\d+)\)$/.exec(t);
  return m ? Number(m[1]) : null;
}

/** True when `from -> to` is in the closed widening set. */
export function isAllowedWidening(from: string, to: string): boolean {
  const f = from.trim();
  const t = to.trim();
  if (f === t) return false;
  const nf = parseNumeric(f);
  const nt = parseNumeric(t);
  if (nf && nt) return nt.p >= nf.p && nt.s >= nf.s && nt.p - nt.s >= nf.p - nf.s;
  // numeric(p,s) -> unconstrained numeric keeps every value (0252, U-148).
  if (nf && t === 'numeric') return true;
  const vf = parseVarchar(f);
  if (vf !== null) {
    if (t === 'text') return true;
    const vt = parseVarchar(t);
    return vt !== null && vt > vf;
  }
  if (f === 'smallint') return t === 'integer' || t === 'bigint';
  if (f === 'integer') return t === 'bigint';
  return false;
}

// ── Live schema ──────────────────────────────────────────────────────

export interface LiveColumn {
  name: string;
  /** format_type output, e.g. `numeric(19,4)`, `character varying(255)`, `uuid[]`. */
  type: string;
  nullable: boolean;
  hasDefault: boolean;
  generated: boolean;
  attnum: number;
}

export interface LiveFk {
  name: string;
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete: string;
  deferrable: boolean;
}

export interface LiveUnique {
  table: string;
  name: string;
  definition: string;
  /** Plain columns of the index; expression parts are listed in `expressionColumns`. */
  columns: string[];
  /** Column names found inside expression parts and the WHERE predicate. */
  expressionColumns: string[];
  partial: boolean;
}

export interface LiveTrigger {
  table: string;
  name: string;
  definition: string;
  timing: 'BEFORE' | 'AFTER' | 'INSTEAD OF';
  events: string[];
  functionBody: string;
}

export interface LiveTable {
  name: string;
  columns: LiveColumn[];
  pkColumns: string[];
}

export interface LiveSchema {
  tables: Map<string, LiveTable>;
  fks: LiveFk[];
  uniques: LiveUnique[];
  triggers: LiveTrigger[];
}

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

export async function readLiveSchema(dbi: DbLike = db): Promise<LiveSchema> {
  const tables = new Map<string, LiveTable>();
  const colRows = (await dbi.execute(sql`
    SELECT c.relname AS table_name, a.attname AS column_name,
           format_type(a.atttypid, a.atttypmod) AS type,
           NOT a.attnotnull AS nullable,
           a.atthasdef AS has_default,
           (a.attgenerated <> '' OR a.attidentity <> '') AS generated,
           a.attnum
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname, a.attnum
  `)).rows as Array<{ table_name: string; column_name: string; type: string; nullable: boolean; has_default: boolean; generated: boolean; attnum: number }>;
  for (const r of colRows) {
    if (!IDENT_RE.test(r.table_name)) continue;
    let t = tables.get(r.table_name);
    if (!t) {
      t = { name: r.table_name, columns: [], pkColumns: [] };
      tables.set(r.table_name, t);
    }
    t.columns.push({
      name: r.column_name, type: r.type, nullable: r.nullable, hasDefault: r.has_default,
      generated: r.generated, attnum: Number(r.attnum),
    });
  }
  const pkRows = (await dbi.execute(sql`
    SELECT c.relname AS table_name, a.attname AS column_name
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN unnest(i.indkey) WITH ORDINALITY k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
    WHERE n.nspname = 'public' AND i.indisprimary
    ORDER BY c.relname, k.ord
  `)).rows as Array<{ table_name: string; column_name: string }>;
  for (const r of pkRows) tables.get(r.table_name)?.pkColumns.push(r.column_name);

  const fkRows = (await dbi.execute(sql`
    SELECT con.conname AS name, c.relname AS table_name, r.relname AS ref_table,
           con.condeferrable AS deferrable, con.confdeltype AS on_delete,
           (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns,
           (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS ref_columns
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_class r ON r.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE con.contype = 'f' AND n.nspname = 'public'
    ORDER BY c.relname, con.conname
  `)).rows as Array<{ name: string; table_name: string; ref_table: string; deferrable: boolean; on_delete: string; columns: string[]; ref_columns: string[] }>;
  const fks: LiveFk[] = fkRows.map((r) => ({
    name: r.name, table: r.table_name, columns: r.columns, refTable: r.ref_table, refColumns: r.ref_columns,
    onDelete: { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }[r.on_delete] ?? r.on_delete,
    deferrable: r.deferrable,
  }));

  const uqRows = (await dbi.execute(sql`
    SELECT c.relname AS table_name, ic.relname AS name, pg_get_indexdef(i.indexrelid) AS definition,
           i.indpred IS NOT NULL AS partial,
           (SELECT array_agg(COALESCE(a.attname::text, '') ORDER BY k.ord) FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
              LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum AND k.attnum > 0) AS columns
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND i.indisunique AND NOT i.indisprimary
    ORDER BY c.relname, ic.relname
  `)).rows as Array<{ table_name: string; name: string; definition: string; partial: boolean; columns: string[] }>;
  const uniques: LiveUnique[] = uqRows.map((r) => {
    const t = tables.get(r.table_name);
    const names = new Set((t?.columns ?? []).map((c) => c.name));
    const plain = (r.columns ?? []).filter((c) => c !== '');
    const tail = r.definition.slice(r.definition.indexOf('(')) ;
    const expressionColumns = [...new Set((tail.match(/[a-z_][a-z0-9_]*/g) ?? []).filter((w) => names.has(w) && !plain.includes(w)))];
    return { table: r.table_name, name: r.name, definition: r.definition, columns: plain, expressionColumns, partial: r.partial };
  });

  const trgRows = (await dbi.execute(sql`
    SELECT c.relname AS table_name, t.tgname AS name, pg_get_triggerdef(t.oid) AS definition, p.prosrc AS body
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE n.nspname = 'public' AND NOT t.tgisinternal
    ORDER BY c.relname, t.tgname
  `)).rows as Array<{ table_name: string; name: string; definition: string; body: string }>;
  const triggers: LiveTrigger[] = trgRows.map((r) => {
    const m = /\b(BEFORE|AFTER|INSTEAD OF)\s+(.+?)\s+ON\s/.exec(r.definition);
    const events = (m?.[2] ?? '').split(/\s+OR\s+/).map((e) => e.replace(/\s+OF\s+.*$/, '').trim().toUpperCase());
    return {
      table: r.table_name, name: r.name, definition: r.definition,
      timing: (m?.[1] ?? 'AFTER') as LiveTrigger['timing'], events, functionBody: r.body,
    };
  });

  return { tables, fks, uniques, triggers };
}

// ── Plan ─────────────────────────────────────────────────────────────

export class PortabilityPlanError extends Error {
  constructor(public code: string, message: string, public details: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
    this.name = 'PortabilityPlanError';
  }
}

export interface ArchiveColumn {
  name: string;
  /** Declared type in the manifest (format_type). */
  type: string;
  /** SQL select expression for the archive projection, e.g. `a."memo"` or `NULL::text AS "smtp_pass"`. */
  select: string;
  redacted: boolean;
  nulledReference: string | null;
}

export interface TablePlan {
  name: string;
  bucket: 'tenant' | 'child';
  pk: PkShape;
  pkColumn: string | null;
  /** Live columns in attnum order, generated columns excluded. */
  columns: LiveColumn[];
  /** Archive projection A(T). */
  archive: ArchiveColumn[];
  /** Canonical projection C(T) column names. */
  canonical: string[];
  /** Fingerprint projection F(T) column names. */
  fingerprint: string[];
  /** Columns inserted on import (archive columns minus omit-pk). */
  insert: string[];
  /** Columns rewritten on import, excluded from C(T). */
  regenerate: string[];
  nullOnImport: string[];
  /** FK columns that close a nullable FK cycle: inserted as NULL, set after every table is in. */
  deferredColumns: string[];
  /** Columns decrypted on export and encrypted again on import (SECRET_COLUMNS action `reencrypt`, M5); not in C(T). */
  reencryptColumns: string[];
  fileColumns: Array<{ column: string; rule: FileColumnRule }>;
  /** Soft references classified for this table. */
  softRefs: Array<{ column: string; cls: SoftRefClass; isArray: boolean }>;
  globalFks: Array<{ column: string; refTable: string; refColumn: string; strategy: GlobalRefStrategy; nullable: boolean }>;
  nulledReferences: Array<{ column: string; target: string }>;
  triggers: Array<{ name: string; cls: TriggerClass }>;
}

/**
 * The columns of `t` that name a person: real FKs into users and SOFT_REFS of
 * class identity. An AI change's connection is no person: it is a user of its
 * archive (mcp-backup-v1) or refused.
 */
export function personColumns(t: TablePlan): string[] {
  return t.softRefs.filter((s) => s.cls === 'identity' && `${t.name}.${s.column}` !== 'mcp_actions.connection_id').map((s) => s.column);
}

/** The columns of `t` that can only hold a user (single-column FKs into users). */
export function userFkColumns(plan: PortabilityPlan, t: TablePlan): Array<{ column: string; nullable: boolean }> {
  return plan.live.fks.filter((f) => f.table === t.name && f.refTable === 'users' && f.columns.length === 1)
    .flatMap((f) => t.columns.filter((c) => c.name === f.columns[0]).map((c) => ({ column: c.name, nullable: c.nullable })));
}

export interface PortabilityPlan {
  /** Archived tables (tenant + child), parents first. */
  tables: TablePlan[];
  byName: Map<string, TablePlan>;
  excluded: Record<string, ExcludedTable>;
  global: string[];
  identity: readonly string[];
  /** Every table with tenant scope (archived, excluded tenant/child scopes), for delete and counts. */
  scoped: string[];
  live: LiveSchema;
  bucketOf: Map<string, Bucket>;
  /** Delete-side-effect targets (rule 8): must be deleted after their source tables. */
  sideEffectEdges: Array<{ source: string; target: string }>;
  /** Nullable FK edges removed to make the insert order acyclic. */
  deferredFks: Array<{ table: string; columns: string[]; refTable: string }>;
  /** `table.column` -> rule, for every redacted column. */
  redactedColumns: Record<string, string>;
}

/** The scope predicate for a table, with `$1` the tenant id and `alias` the table alias. */
export function scopeSql(plan: PortabilityPlan, table: string, alias: string, depth = 0): string {
  const live = plan.live.tables.get(table);
  if (!live) throw new PortabilityPlanError('UNKNOWN_TABLE', table);
  if (live.columns.some((c) => c.name === 'tenant_id')) return `${alias}."tenant_id" = $1`;
  const child = CHILD_TABLES[table];
  if (!child) throw new PortabilityPlanError('NO_SCOPE', `${table} has neither tenant_id nor a CHILD_TABLES entry`);
  const p = `p${depth + 1}`;
  return `${alias}."${child.column}" IN (SELECT ${p}."id" FROM "${child.parent}" ${p} WHERE ${scopeSql(plan, child.parent, p, depth + 1)})`;
}

function key(table: string, column: string): string {
  return `${table}.${column}`;
}

function findFamily(prefix: string): boolean {
  return DESKTOP_UNMOUNTED.some((f) => f.prefix === prefix);
}

function isNumericType(t: string): boolean {
  return /^(numeric|decimal)/.test(t);
}

function topoOrder(tables: string[], edges: Array<{ child: string; parent: string }>): { order: string[]; cyclic: string[] } {
  const inSet = new Set(tables);
  const deps = new Map<string, Set<string>>();
  const kids = new Map<string, Set<string>>();
  for (const t of tables) deps.set(t, new Set());
  for (const e of edges) {
    if (!inSet.has(e.child) || !inSet.has(e.parent) || e.child === e.parent) continue;
    deps.get(e.child)!.add(e.parent);
    if (!kids.has(e.parent)) kids.set(e.parent, new Set());
    kids.get(e.parent)!.add(e.child);
  }
  const order: string[] = [];
  let ready = tables.filter((t) => deps.get(t)!.size === 0).sort();
  const done = new Set<string>();
  while (ready.length > 0) {
    const next = ready.shift()!;
    order.push(next);
    done.add(next);
    const fresh: string[] = [];
    for (const c of kids.get(next) ?? []) {
      const d = deps.get(c)!;
      d.delete(next);
      if (d.size === 0 && !done.has(c)) fresh.push(c);
    }
    if (fresh.length > 0) ready = [...ready, ...fresh].sort();
  }
  return { order, cyclic: tables.filter((t) => !done.has(t)).sort() };
}

/**
 * Build the plan from the live schema. Throws PortabilityPlanError on any
 * unclassified or stale object (fail closed).
 */
export async function buildPortabilityPlan(dbi: DbLike = db): Promise<PortabilityPlan> {
  const live = await readLiveSchema(dbi);
  const all = [...live.tables.keys()].sort();
  // Classification problems are collected so one run reports every
  // unclassified object; the first one gives the error code.
  const problems: Array<{ code: string; message: string }> = [];
  const fail = (code: string, message: string): void => {
    problems.push({ code, message });
  };
  const flush = (): void => {
    if (problems.length === 0) return;
    const first = problems[0]!;
    throw new PortabilityPlanError(first.code, problems.map((p) => `${p.code}: ${p.message}`).join('; '), { problems });
  };
  const liveSet = new Set(all);
  const has = (t: string, c: string) => live.tables.get(t)?.columns.some((x) => x.name === c) ?? false;
  const col = (t: string, c: string) => live.tables.get(t)?.columns.find((x) => x.name === c);

  // Rule 0: exactly one bucket per table.
  const bucketOf = new Map<string, Bucket>();
  const multi: string[] = [];
  const identitySet = new Set<string>(IDENTITY_TABLES);
  for (const t of all) {
    const buckets: Bucket[] = [];
    if (identitySet.has(t)) buckets.push('identity');
    if (t in GLOBAL_TABLES) buckets.push('global');
    if (t in EXCLUDED_TENANT_ARCHIVE_TABLES) buckets.push('excluded');
    if (buckets.length === 0) {
      if (has(t, 'tenant_id')) buckets.push('tenant');
      else if (t in CHILD_TABLES) buckets.push('child');
    }
    if (buckets.length > 1) multi.push(`${t} (${buckets.join(', ')})`);
    if (buckets.length === 1) bucketOf.set(t, buckets[0]!);
  }
  const unclassified = all.filter((t) => !bucketOf.has(t) && !multi.some((m) => m.startsWith(`${t} `)));
  if (unclassified.length > 0 || multi.length > 0) {
    throw new PortabilityPlanError('UNCLASSIFIED_TABLE', `no bucket: [${unclassified.join(', ')}]; several buckets: [${multi.join('; ')}]`, { unclassified, multi });
  }
  // Stale entries.
  const stale = [
    ...Object.keys(GLOBAL_TABLES), ...Object.keys(EXCLUDED_TENANT_ARCHIVE_TABLES), ...Object.keys(CHILD_TABLES),
  ].filter((t) => !liveSet.has(t));
  if (stale.length > 0) throw new PortabilityPlanError('STALE_ENTRY', `tables no longer live: ${stale.join(', ')}`, { stale });
  for (const [t, v] of Object.entries(CHILD_TABLES)) {
    if (!has(t, v.column)) throw new PortabilityPlanError('STALE_ENTRY', `CHILD_TABLES ${t}.${v.column} is not a live column`);
    if (has(t, 'tenant_id')) throw new PortabilityPlanError('INVALID_CHILD', `${t} has tenant_id and a CHILD_TABLES entry`);
    const pb = bucketOf.get(v.parent);
    const parentOk = pb === 'tenant' || pb === 'child' || (pb === 'excluded' && (has(v.parent, 'tenant_id') || v.parent in CHILD_TABLES));
    if (!parentOk || live.tables.get(v.parent)?.pkColumns.join() !== 'id') {
      throw new PortabilityPlanError('INVALID_CHILD', `${t} -> ${v.parent}: the parent must be a tenant-scoped table with a uuid pk "id"`);
    }
  }
  // Child chains must terminate (no cycles).
  for (const t of Object.keys(CHILD_TABLES)) {
    const seen = new Set<string>();
    let cur: string | undefined = t;
    while (cur && cur in CHILD_TABLES) {
      if (seen.has(cur)) throw new PortabilityPlanError('INVALID_CHILD', `CHILD_TABLES cycle at ${cur}`);
      seen.add(cur);
      cur = CHILD_TABLES[cur]!.parent;
    }
  }

  // Rule 1: exclusion categories.
  const byCategory = new Map<ExcludedCategory, string[]>();
  for (const [t, e] of Object.entries(EXCLUDED_TENANT_ARCHIVE_TABLES)) {
    if (!EXCLUDED_CATEGORIES.includes(e.category)) fail('INVALID_EXCLUSION', `${t}: unknown category ${e.category}`);
    byCategory.set(e.category, [...(byCategory.get(e.category) ?? []), t]);
    const lt = live.tables.get(t)!;
    const names = lt.columns.map((c) => c.name);
    const numeric = lt.columns.filter((c) => isNumericType(c.type)).map((c) => c.name);
    // Scope.
    if (e.scope === 'tenant' && !has(t, 'tenant_id')) fail('INVALID_EXCLUSION', `${t}: scope tenant but no tenant_id column`);
    if (e.scope.startsWith('child-of:')) {
      const parent = e.scope.slice('child-of:'.length);
      if (CHILD_TABLES[t]?.parent !== parent) fail('INVALID_EXCLUSION', `${t}: scope ${e.scope} needs a matching CHILD_TABLES entry`);
    }
    if (e.scope === 'none') {
      if (t in CHILD_TABLES) fail('INVALID_EXCLUSION', `${t}: scope none but listed in CHILD_TABLES`);
      if (has(t, 'tenant_id') && !(key(t, 'tenant_id') in CROSS_TENANT_COLUMNS)) {
        fail('INVALID_EXCLUSION', `${t}: scope none with a tenant_id column needs a CROSS_TENANT_COLUMNS entry`);
      }
    }
    // Category evidence.
    switch (e.category) {
      case 'secret':
        if (!names.some((n) => SECRET_COLUMN_RE.test(n))) fail('INVALID_EXCLUSION', `${t}: category secret but no secret-pattern column`);
        break;
      case 'session-token':
        if (!names.some((n) => /(expires|expiry|token|code_hash|fingerprint_hash)/i.test(n))) {
          fail('INVALID_EXCLUSION', `${t}: category session-token needs an expiry or token/code-hash column`);
        }
        break;
      case 'server-feature': {
        const evidence = [e.family !== undefined, e.firmKeyed === true, e.cascadeOf !== undefined].filter(Boolean).length;
        if (evidence !== 1) fail('INVALID_EXCLUSION', `${t}: server-feature needs exactly one of family, firmKeyed, cascadeOf`);
        if (e.family !== undefined && !findFamily(e.family)) fail('INVALID_EXCLUSION', `${t}: family ${e.family} is not a DESKTOP_UNMOUNTED prefix`);
        if (e.firmKeyed) {
          const f = col(t, 'firm_id');
          if (!f || f.nullable) fail('INVALID_EXCLUSION', `${t}: firmKeyed needs a NOT NULL firm_id column`);
        }
        if (e.cascadeOf !== undefined) {
          const target = e.cascadeOf;
          if (!(target in EXCLUDED_TENANT_ARCHIVE_TABLES)) fail('INVALID_EXCLUSION', `${t}: cascadeOf ${target} is not excluded`);
          const fk = live.fks.find((f) => f.table === t && f.refTable === target && f.columns.every((c) => !col(t, c)!.nullable));
          if (!fk) fail('INVALID_EXCLUSION', `${t}: cascadeOf ${target} needs a NOT NULL FK into it`);
        }
        break;
      }
      default:
        break;
    }
    if (e.category !== 'derived' && e.category !== 'server-feature' && numeric.length > 0) {
      fail('INVALID_EXCLUSION', `${t}: excluded as ${e.category} but has numeric columns ${numeric.join(', ')}`);
    }
  }
  if ((byCategory.get('derived') ?? []).join() !== 'gl_version_stamps') fail('INVALID_EXCLUSION', 'derived must be exactly {gl_version_stamps}');
  if ((byCategory.get('provenance') ?? []).join() !== 'tenant_archive_imports') fail('INVALID_EXCLUSION', 'provenance must be exactly {tenant_archive_imports}');

  const archived = all.filter((t) => bucketOf.get(t) === 'tenant' || bucketOf.get(t) === 'child');
  const archivedSet = new Set(archived);
  const remappedTables = new Set([...archived, 'tenants', 'users', 'user_tenant_access']);

  // FK order and R6 (no cycles, known self references, nothing deferrable).
  const deferrable = live.fks.filter((f) => f.deferrable).map((f) => `${f.table}.${f.name}`);
  if (deferrable.length > 0) throw new PortabilityPlanError('DEFERRABLE_CONSTRAINT', deferrable.join(', '), { deferrable });
  const selfRefs = live.fks.filter((f) => f.table === f.refTable).map((f) => `${f.table}.${f.columns.join('+')}`);
  const unknownSelf = selfRefs.filter((s) => !KNOWN_SELF_REFERENCES.includes(s));
  if (unknownSelf.length > 0) throw new PortabilityPlanError('UNKNOWN_SELF_REFERENCE', unknownSelf.join(', '), { unknownSelf });
  const edges = [
    ...live.fks.map((f) => ({ child: f.table, parent: f.refTable })),
    ...Object.entries(CHILD_TABLES).map(([t, v]) => ({ child: t, parent: v.parent })),
  ];
  // FK cycles are tolerated only when an edge of the cycle has nullable
  // columns: that edge is "deferred" (the import inserts NULL, then updates
  // the column after every table is in), and the remaining graph must be
  // acyclic (R6). A cycle of NOT NULL edges fails closed.
  const deferredFks: LiveFk[] = [];
  let orderEdges = edges;
  for (;;) {
    const r = topoOrder(all, orderEdges);
    if (r.cyclic.length === 0) break;
    const cyclicSet = new Set(r.cyclic);
    const candidate = live.fks
      .filter((f) => cyclicSet.has(f.table) && cyclicSet.has(f.refTable) && f.table !== f.refTable
        && !deferredFks.includes(f) && f.columns.every((c) => col(f.table, c)!.nullable))
      .sort((x, y) => `${x.table}.${x.name}`.localeCompare(`${y.table}.${y.name}`))[0];
    if (!candidate) throw new PortabilityPlanError('FK_CYCLE', r.cyclic.join(', '), { cyclic: r.cyclic });
    deferredFks.push(candidate);
    orderEdges = orderEdges.filter((e) => !(e.child === candidate.table && e.parent === candidate.refTable));
  }
  // Soft references (tenant-ref) order referrers after their targets when
  // that keeps the graph acyclic (journal_lines after transactions, so the
  // 0144 stamp triggers see the transaction rows on import); cyclic hints
  // (transactions <-> recurring_schedules) are dropped deterministically.
  let hintEdges = orderEdges;
  const softEdges = Object.entries(SOFT_REFS)
    .filter(([, v]) => v.startsWith('tenant-ref:'))
    .map(([k, v]) => ({ child: k.split('.')[0]!, parent: v.slice('tenant-ref:'.length) }))
    .filter((e) => e.child !== e.parent && archivedSet.has(e.child) && archivedSet.has(e.parent))
    .sort((x, y) => `${x.child}>${x.parent}`.localeCompare(`${y.child}>${y.parent}`));
  for (const e of softEdges) {
    if (hintEdges.some((h) => h.child === e.child && h.parent === e.parent)) continue;
    const trial = [...hintEdges, e];
    if (topoOrder(archived, trial).cyclic.length === 0) hintEdges = trial;
  }
  const order = topoOrder(archived, hintEdges).order;

  // Rule 2: pk shapes (R5).
  const fkRefCount = new Map<string, number>();
  for (const f of live.fks) fkRefCount.set(f.refTable, (fkRefCount.get(f.refTable) ?? 0) + 1);
  const pkShape = (t: string): { pk: PkShape; pkColumn: string | null } => {
    const lt = live.tables.get(t)!;
    if (lt.pkColumns.length === 1) {
      const c = col(t, lt.pkColumns[0]!)!;
      if (c.type === 'uuid') return { pk: 'uuid', pkColumn: c.name };
      if (/^(bigint|integer|smallint)$/.test(c.type)) {
        if ((fkRefCount.get(t) ?? 0) > 0) throw new PortabilityPlanError('UNCLASSIFIED_PK', `${t}.${c.name}: referenced integer primary key (R5)`);
        return { pk: 'omit-pk', pkColumn: c.name };
      }
      throw new PortabilityPlanError('UNCLASSIFIED_PK', `${t}.${c.name}: primary key of type ${c.type}`);
    }
    return { pk: 'no-pk', pkColumn: null };
  };

  // Rule 8: triggers.
  const triggerKeys = new Set(live.triggers.map((g) => key(g.table, g.name)));
  const staleTriggers = Object.keys(TRIGGERS).filter((k) => !triggerKeys.has(k));
  if (staleTriggers.length > 0) throw new PortabilityPlanError('STALE_ENTRY', `triggers: ${staleTriggers.join(', ')}`);
  const sideEffectEdges: Array<{ source: string; target: string }> = [];
  for (const g of live.triggers) {
    const cls = TRIGGERS[key(g.table, g.name)];
    const writes = /\b(insert\s+into|update\s+[a-z_"]+\s+set)\b/i.test(g.functionBody);
    if (!cls) {
      const hint = g.timing === 'AFTER' && g.events.includes('DELETE') && writes
        ? ' (an AFTER DELETE trigger that writes another table: classify as delete-side-effect:<table>)' : '';
      fail('UNCLASSIFIED_TRIGGER', `${key(g.table, g.name)}${hint}`);
      continue;
    }
    if (g.timing === 'AFTER' && g.events.includes('DELETE') && writes && !cls.startsWith('delete-side-effect:')) {
      throw new PortabilityPlanError('UNCLASSIFIED_TRIGGER', `${key(g.table, g.name)}: AFTER DELETE trigger writes to another table; classify as delete-side-effect:<table>`);
    }
    if (cls.startsWith('delete-side-effect:')) {
      const target = cls.slice('delete-side-effect:'.length);
      if (!liveSet.has(target) || !new RegExp(`\\b${target}\\b`).test(g.functionBody)) {
        fail('INVALID_TRIGGER', `${key(g.table, g.name)}: body does not write ${target}`);
      }
      sideEffectEdges.push({ source: g.table, target });
    }
    if (cls === 'insert-safe' && g.events.includes('INSERT')) fail('INVALID_TRIGGER', `${key(g.table, g.name)}: insert-safe but fires on INSERT`);
  }

  // Rule 5b, S-g, CROSS_TENANT, TYPE_CHANGES validations that span tables.
  for (const [k, v] of Object.entries(TYPE_CHANGES)) {
    if (!isAllowedWidening(v.from, v.to)) fail('INVALID_TYPE_CHANGE', `${k}: ${v.from} -> ${v.to} is not in the closed widening set`);
  }
  for (const k of Object.keys(VOLATILE_COLUMNS)) {
    const [t, c] = k.split('.') as [string, string];
    const lc = col(t, c);
    if (!lc) throw new PortabilityPlanError('STALE_ENTRY', `VOLATILE_COLUMNS ${k}`);
    const isTs = /^timestamp/.test(lc.type);
    const isCache = /(_cache_|^local_cache_path$)/.test(c);
    const isLabel = /^(character varying|text)/.test(lc.type) && /^(name|slug|label|display_name|title)$/.test(c);
    if (!(isTs || isCache || isLabel) || /^(numeric|date$|boolean|uuid)/.test(lc.type) || /status|state/.test(c)) {
      fail('INVALID_VOLATILE', `${k} (${lc.type}) violates the volatile-column shape rule`);
    }
    if (!VOLATILE_COLUMNS[k]!.producedBy) fail('INVALID_VOLATILE', `${k}: no producing case`);
  }
  for (const k of Object.keys(CROSS_TENANT_COLUMNS)) {
    const [t, c] = k.split('.') as [string, string];
    if (!col(t, c)) throw new PortabilityPlanError('STALE_ENTRY', `CROSS_TENANT_COLUMNS ${k}`);
    if (CROSS_TENANT_COLUMNS[k] === 'set-null' && !col(t, c)!.nullable) fail('INVALID_CROSS_TENANT', `${k}: set-null on a NOT NULL column`);
  }
  // Every tenant-pointing column outside the tenant's own scope must be listed.
  for (const t of all) {
    const b = bucketOf.get(t)!;
    const lt = live.tables.get(t)!;
    for (const c of lt.columns) {
      const fkToTenants = live.fks.some((f) => f.table === t && f.refTable === 'tenants' && f.columns.includes(c.name));
      const named = c.name === 'tenant_id' || /(^|_)tenant_id$/.test(c.name);
      if (!fkToTenants && !named) continue;
      if (c.name === 'tenant_id' && (b === 'tenant' || b === 'identity' || (b === 'excluded' && EXCLUDED_TENANT_ARCHIVE_TABLES[t]!.scope === 'tenant'))) continue;
      if (c.type.endsWith('[]')) continue; // uuid[] tenant sets live in excluded firm tables
      if (!(key(t, c.name) in CROSS_TENANT_COLUMNS)) {
        throw new PortabilityPlanError('UNCLASSIFIED_CROSS_TENANT', `${key(t, c.name)} points at a tenant from outside its scope; add it to CROSS_TENANT_COLUMNS`);
      }
    }
  }

  // Per-table classification of archived (+ identity for columns rules).
  const classifiedTables = [...archived, ...IDENTITY_TABLES];
  const classifiedSet = new Set(classifiedTables);
  const staleKeys = (name: string, obj: Record<string, unknown>, check: (t: string, c: string) => boolean) => {
    const s = Object.keys(obj).filter((k) => {
      const [t, c] = k.split('.') as [string, string];
      return !col(t, c) || !check(t, c);
    });
    if (s.length > 0) throw new PortabilityPlanError('STALE_ENTRY', `${name}: ${s.join(', ')}`);
  };
  staleKeys('SOFT_REFS', SOFT_REFS, (t) => classifiedSet.has(t));
  staleKeys('SECRET_COLUMNS', SECRET_COLUMNS, (t, c) => classifiedSet.has(t) && SECRET_COLUMN_RE.test(c));
  staleKeys('JSON_CONFIG_COLUMNS', JSON_CONFIG_COLUMNS, (t, c) => classifiedSet.has(t) && JSON_CONFIG_RE.test(c) && /json/.test(col(t, c)!.type));
  staleKeys('OMITTABLE_COLUMNS', OMITTABLE_COLUMNS, (t) => archivedSet.has(t));
  for (const t of [...Object.keys(OMITTABLE_TABLES), ...Object.keys(OMITTABLE_ROW_FILTERS)]) {
    if (!archivedSet.has(t)) throw new PortabilityPlanError('STALE_ENTRY', `OMITTABLE_TABLES / OMITTABLE_ROW_FILTERS: ${t}`);
  }
  staleKeys('STRIPPED_JSON_COLUMNS', STRIPPED_JSON_COLUMNS, (t, c) => archivedSet.has(t) && /json/.test(col(t, c)!.type));
  staleKeys('FILE_COLUMNS', FILE_COLUMNS, (t) => classifiedSet.has(t));
  staleKeys('UNIQUE_INDEX_RULES', UNIQUE_INDEX_RULES, (t) => classifiedSet.has(t));
  staleKeys('GLOBAL_FK_RULES', GLOBAL_FK_RULES, (t) => archivedSet.has(t));
  for (const [t, nk] of Object.entries(NATURAL_KEYS)) {
    if (!liveSet.has(t) || nk.columns.some((c) => !col(t, c))) throw new PortabilityPlanError('STALE_ENTRY', `NATURAL_KEYS ${t}`);
  }
  for (const [k, v] of Object.entries(SOFT_REFS)) {
    const target = v.includes(':') ? v.slice(v.indexOf(':') + 1) : null;
    if (v.startsWith('tenant-ref:') && !archivedSet.has(target!)) fail('INVALID_SOFT_REF', `${k}: ${v} does not name an archived table`);
    if (v.startsWith('mixed-ref:') && !(archivedSet.has(target!) && col(target!, 'tenant_id')?.nullable && target! in NATURAL_KEYS)) {
      fail('INVALID_SOFT_REF', `${k}: ${v} needs an archived table with nullable tenant_id and a NATURAL_KEYS entry`);
    }
    if (v.startsWith('global-ref:') && target !== 'null' && !(target! in GLOBAL_TABLES && target! in NATURAL_KEYS)) {
      fail('INVALID_SOFT_REF', `${k}: ${v} needs a global table with a NATURAL_KEYS entry`);
    }
    if (v.startsWith('excluded-ref:')) {
      const [t, c] = k.split('.') as [string, string];
      if (!(target! in EXCLUDED_TENANT_ARCHIVE_TABLES)) fail('INVALID_SOFT_REF', `${k}: ${target} is not excluded`);
      if (!col(t, c)!.nullable) fail('INVALID_SOFT_REF', `${k}: NOT NULL reference into excluded ${target} (rule 4c: exclude the table)`);
    }
  }

  const tables: TablePlan[] = [];
  const redactedColumns: Record<string, string> = {};
  const planFor = (t: string): TablePlan => {
    const lt = live.tables.get(t)!;
    const bucket = bucketOf.get(t) as 'tenant' | 'child';
    const { pk, pkColumn } = pkShape(t);
    const columns = lt.columns.filter((c) => !c.generated);
    const fkCols = new Map<string, LiveFk>();
    for (const f of live.fks) if (f.table === t) for (const c of f.columns) fkCols.set(c, f);

    const softRefs: TablePlan['softRefs'] = [];
    const globalFks: TablePlan['globalFks'] = [];
    const nulledReferences: TablePlan['nulledReferences'] = [];
    const nullOnImport: string[] = [];
    const regenerate: string[] = [];
    const reencryptColumns: string[] = [];
    const fileColumns: TablePlan['fileColumns'] = [];
    const nulledOnExport = new Map<string, string>(); // column -> reason/target

    for (const c of columns) {
      const k = key(t, c.name);
      const fk = fkCols.get(c.name);
      const isUuid = /^uuid(\[\])?$/.test(c.type);
      if (fk) {
        const rb = bucketOf.get(fk.refTable);
        if (rb === 'global') {
          const strategy = GLOBAL_FK_RULES[k];
          if (!strategy) fail('UNCLASSIFIED_GLOBAL_FK', `${k} -> ${fk.refTable}`);
          else {
            if (strategy === 'map-by-natural-key' && !(fk.refTable in NATURAL_KEYS)) fail('INVALID_GLOBAL_FK', `${k}: ${fk.refTable} has no NATURAL_KEYS entry`);
            globalFks.push({ column: c.name, refTable: fk.refTable, refColumn: fk.refColumns[fk.columns.indexOf(c.name)]!, strategy, nullable: c.nullable });
          }
        } else if (rb === 'excluded') {
          if (!c.nullable) fail('UNCLASSIFIED_EXCLUDED_REF', `${k}: NOT NULL FK into excluded ${fk.refTable} (rule 4c: exclude ${t} too)`);
          nulledOnExport.set(c.name, fk.refTable);
          nulledReferences.push({ column: c.name, target: fk.refTable });
        } else if (rb === 'identity' && fk.refTable === 'users') {
          softRefs.push({ column: c.name, cls: 'identity', isArray: false });
        }
      } else if (isUuid && c.name !== 'tenant_id' && !lt.pkColumns.includes(c.name) && !(lt.pkColumns.length > 1 && lt.pkColumns.includes(c.name))) {
        const cls = SOFT_REFS[k];
        if (!cls) fail('UNCLASSIFIED_SOFT_REF', k);
        else softRefs.push({ column: c.name, cls, isArray: c.type.endsWith('[]') });
        if (cls && (cls.startsWith('excluded-ref:') || cls === 'global-ref:null')) {
          const target = cls.slice(cls.indexOf(':') + 1);
          nulledOnExport.set(c.name, target);
          nulledReferences.push({ column: c.name, target });
        }
      } else if (isUuid && lt.pkColumns.length > 1 && lt.pkColumns.includes(c.name) && !fk) {
        // Composite pk of uuid columns: each part must still be classified.
        const cls = SOFT_REFS[k];
        if (!cls && c.name !== 'tenant_id') fail('UNCLASSIFIED_SOFT_REF', k);
        if (cls) softRefs.push({ column: c.name, cls, isArray: false });
      }
      if (SECRET_COLUMN_RE.test(c.name) && !SECRET_COLUMNS[k]) fail('UNCLASSIFIED_SECRET', k);
      if (/json/.test(c.type) && JSON_CONFIG_RE.test(c.name) && !JSON_CONFIG_COLUMNS[k]) fail('UNCLASSIFIED_JSON_CONFIG', k);
      if (/json/.test(c.type) && STRIPPED_JSON_RE.test(c.name) && !STRIPPED_JSON_COLUMNS[k]) fail('UNCLASSIFIED_JSON_PAYLOAD', k);
      if (STRIPPED_JSON_COLUMNS[k]) {
        if (!/json/.test(c.type)) fail('INVALID_SECRET_RULE', `${k}: stripped column must be json/jsonb`);
        redactedColumns[k] = STRIPPED_JSON_COLUMNS[k]!;
      }
      if (FILE_COLUMN_RE.test(c.name) && !FILE_COLUMNS[k]) fail('UNCLASSIFIED_FILE_COLUMN', k);
      const fr = FILE_COLUMNS[k];
      if (fr) {
        if (fr.resolver === 'null') { if (!c.nullable) fail('INVALID_FILE_COLUMN', `${k}: null resolver on NOT NULL column`); nullOnImport.push(c.name); }
        if (fr.resolver !== 'not-a-file' && fr.resolver !== 'external' && fr.resolver !== 'null') fileColumns.push({ column: c.name, rule: fr });
        if (fr.resolver === 'provider-path-mirror' && !FILE_COLUMNS[key(t, fr.mirrorOf ?? '')]) fail('INVALID_FILE_COLUMN', `${k}: mirrorOf must name a provider-key column`);
      }
      const uq = UNIQUE_INDEX_RULES[k];
      if (uq === 'null') { if (!c.nullable) fail('INVALID_UNIQUE_RULE', `${k}: null on NOT NULL`); nullOnImport.push(c.name); }
      if (uq === 'regenerate' || uq === 'force-false') regenerate.push(c.name);
      const sec = SECRET_COLUMNS[k];
      if (sec?.action === 'redact') {
        if (!c.nullable && !c.hasDefault && !sec.replacement) fail('INVALID_SECRET_RULE', `${k}: redact needs a replacement on a NOT NULL column without default`);
        redactedColumns[k] = sec.reason;
      }
      if (sec?.action === 'reencrypt') {
        if (!c.nullable || !/^(text|character varying)/.test(c.type)) fail('INVALID_SECRET_RULE', `${k}: reencrypt needs a nullable text column`);
        reencryptColumns.push(c.name);
      }
      const jc = JSON_CONFIG_COLUMNS[k];
      if (jc === 'secret') {
        if (!c.nullable && !c.hasDefault) fail('INVALID_SECRET_RULE', `${k}: secret jsonb must be nullable or defaulted`);
        redactedColumns[k] = 'secret configuration';
      }
    }

    // Rule 3: unique indexes.
    const remappedCols = new Set<string>(['tenant_id']);
    if (pkColumn && pk === 'uuid') remappedCols.add(pkColumn);
    for (const [c, f] of fkCols) if (remappedTables.has(f.refTable)) remappedCols.add(c);
    for (const s of softRefs) if (s.cls.startsWith('tenant-ref:') || s.cls === 'identity' || s.cls.startsWith('mixed-ref:') || s.cls === 'polymorphic') remappedCols.add(s.column);
    if (CHILD_TABLES[t]) remappedCols.add(CHILD_TABLES[t]!.column);
    for (const u of live.uniques.filter((u) => u.table === t)) {
      const cols = [...u.columns, ...u.expressionColumns];
      if (cols.some((c) => remappedCols.has(c))) continue;
      const ruled = cols.length === 1 && UNIQUE_INDEX_RULES[key(t, cols[0]!)];
      if (!ruled) fail('UNCLASSIFIED_UNIQUE', `${t}.${u.name} (${u.definition})`);
    }

    // Projections.
    const archive: ArchiveColumn[] = columns.map((c) => {
      const k = key(t, c.name);
      const sec = SECRET_COLUMNS[k];
      const jc = JSON_CONFIG_COLUMNS[k];
      const nulledTarget = nulledOnExport.get(c.name) ?? null;
      let select = `a."${c.name}"`;
      let redacted = false;
      if (sec?.action === 'redact') {
        select = `${sec.replacement ?? 'NULL'}::${c.type} AS "${c.name}"`;
        redacted = true;
      } else if (jc === 'secret') {
        select = `NULL::${c.type} AS "${c.name}"`;
        redacted = true;
      } else if (nulledTarget) {
        select = `NULL::${c.type} AS "${c.name}"`;
      } else if (STRIPPED_JSON_COLUMNS[k]) {
        select = stripSecretKeysSql(c.name, c.type);
      }
      return { name: c.name, type: c.type, select, redacted, nulledReference: nulledTarget };
    });
    const dropFromCanonical = new Set([...regenerate, ...nullOnImport, ...reencryptColumns, ...fileColumns.map((f) => f.column)]);
    if (pk === 'omit-pk' && pkColumn) dropFromCanonical.add(pkColumn);
    const canonical = archive.map((c) => c.name).filter((n) => !dropFromCanonical.has(n));
    const fingerprint = columns.map((c) => c.name).filter((n) => !(key(t, n) in VOLATILE_COLUMNS));
    const insert = archive.map((c) => c.name).filter((n) => !(pk === 'omit-pk' && n === pkColumn));
    const deferredColumns = deferredFks.filter((f) => f.table === t).flatMap((f) => f.columns);
    return {
      name: t, bucket, pk, pkColumn, columns, archive, canonical, fingerprint, insert, regenerate, nullOnImport,
      deferredColumns, reencryptColumns, fileColumns, softRefs, globalFks, nulledReferences,
      triggers: live.triggers.filter((g) => g.table === t).map((g) => ({ name: g.name, cls: TRIGGERS[key(t, g.name)]! })),
    };
  };
  for (const t of order) tables.push(planFor(t));
  flush();

  // Identity tables: classify their columns too (secret, json, file, soft refs) so canaries fail closed.
  for (const t of IDENTITY_TABLES) {
    const lt = live.tables.get(t)!;
    for (const c of lt.columns) {
      const k = key(t, c.name);
      if (SECRET_COLUMN_RE.test(c.name) && !SECRET_COLUMNS[k]) fail('UNCLASSIFIED_SECRET', k);
      if (/json/.test(c.type) && JSON_CONFIG_RE.test(c.name) && !JSON_CONFIG_COLUMNS[k]) fail('UNCLASSIFIED_JSON_CONFIG', k);
      if (FILE_COLUMN_RE.test(c.name) && !FILE_COLUMNS[k]) fail('UNCLASSIFIED_FILE_COLUMN', k);
      const isUuid = /^uuid(\[\])?$/.test(c.type);
      const fk = live.fks.find((f) => f.table === t && f.columns.includes(c.name));
      if (isUuid && !fk && c.name !== 'id' && c.name !== 'tenant_id' && !SOFT_REFS[k]) fail('UNCLASSIFIED_SOFT_REF', k);
      if (t === 'tenants' && SECRET_COLUMNS[k]?.action === 'redact') redactedColumns[k] = SECRET_COLUMNS[k]!.reason;
    }
    for (const u of live.uniques.filter((u) => u.table === t)) {
      if (t !== 'tenants') continue; // users / user_tenant_access follow the identity rules
      const cols = [...u.columns, ...u.expressionColumns];
      if (!(cols.length === 1 && UNIQUE_INDEX_RULES[key(t, cols[0]!)])) fail('UNCLASSIFIED_UNIQUE', `${t}.${u.name}`);
    }
  }

  flush();

  const scoped = all.filter((t) => {
    const b = bucketOf.get(t);
    if (b === 'tenant' || b === 'child') return true;
    if (b === 'excluded') return EXCLUDED_TENANT_ARCHIVE_TABLES[t]!.scope !== 'none';
    return false;
  });

  return {
    tables,
    byName: new Map(tables.map((t) => [t.name, t])),
    excluded: EXCLUDED_TENANT_ARCHIVE_TABLES,
    global: all.filter((t) => bucketOf.get(t) === 'global'),
    identity: IDENTITY_TABLES,
    scoped,
    live,
    bucketOf,
    sideEffectEdges,
    deferredFks: deferredFks.map((f) => ({ table: f.table, columns: f.columns, refTable: f.refTable })),
    redactedColumns,
  };
}

let cachedPlan: Promise<PortabilityPlan> | null = null;

/** The plan for the default connection, built once per process. */
export function getPortabilityPlan(): Promise<PortabilityPlan> {
  if (!cachedPlan) {
    cachedPlan = buildPortabilityPlan(db).catch((err) => {
      cachedPlan = null;
      throw err;
    });
  }
  return cachedPlan;
}

export function _resetPortabilityPlanForTests(): void {
  cachedPlan = null;
}
