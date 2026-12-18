-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- U-300 (ClientLedger A11, mcp-store-v1): the AI connection Activity store.
--   mcp_settings      per company: MCP on/off, the Read / Create / Edit /
--                     Delete-Void / Send-Print switches (Q-327, Q-329) and a
--                     Require review per write class; `generation` rises on
--                     every settings or connection change (restore detection).
--                     No row = MCP off; a new row starts as Q-328 says
--                     (Read on, writes off, review on) with MCP still off.
--   mcp_connections   one per agent user (the connection id IS the agent user
--                     id): confirm-again after a restore, pending revoke.
--   mcp_actions       one proposal: its steps (method, concrete path, body
--                     text and SHA-256), the engine-built payload text and its
--                     SHA-256, the state, claim and accept.
--   mcp_action_steps  the step ledger (mcp-step-ledger-v1): the entities each
--                     applied step made, written in the posting transaction.
-- Tenant-scoped, no foreign keys to the books (like integrity_runs); never in
-- tenant archives (plan.ts: job-bookkeeping); deleted with the tenant.
-- Existing agent connections bound to one company get a confirmed
-- mcp_connections row. Additive only.

CREATE TABLE IF NOT EXISTS mcp_settings (
  company_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  read_on boolean NOT NULL DEFAULT true,
  create_on boolean NOT NULL DEFAULT false,
  edit_on boolean NOT NULL DEFAULT false,
  delete_void_on boolean NOT NULL DEFAULT false,
  send_print_on boolean NOT NULL DEFAULT false,
  review_create boolean NOT NULL DEFAULT true,
  review_edit boolean NOT NULL DEFAULT true,
  review_delete_void boolean NOT NULL DEFAULT true,
  review_send_print boolean NOT NULL DEFAULT true,
  generation bigint NOT NULL DEFAULT 1,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_mcp_settings_tenant ON mcp_settings (tenant_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_connections (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  needs_confirm boolean NOT NULL DEFAULT false,
  confirmed_at timestamptz,
  revoking_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_mcp_connections_tenant ON mcp_connections (tenant_id, company_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  status varchar(20) NOT NULL CHECK (status IN (
    'refused', 'waiting', 'claimed', 'accepted', 'applying', 'done', 'failed', 'interrupted',
    'rejected', 'superseded', 'undoing', 'undone', 'undo_partial')),
  classes text[] NOT NULL,
  summary varchar(200) NOT NULL,
  steps jsonb NOT NULL,
  payload text NOT NULL,
  payload_sha256 char(64) NOT NULL,
  before_text text,
  account_ids uuid[] NOT NULL DEFAULT '{}',
  ref_ids uuid[] NOT NULL DEFAULT '{}',
  reason varchar(500),
  refused_reason varchar(40),
  next_step integer NOT NULL DEFAULT 0,
  claimed_by uuid,
  claimed_at timestamptz,
  claim_touched_at timestamptz,
  accepted_by uuid,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_mcp_actions_company ON mcp_actions (tenant_id, company_id, status, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_mcp_actions_connection ON mcp_actions (connection_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_action_steps (
  action_id uuid NOT NULL REFERENCES mcp_actions(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  step integer NOT NULL,
  entity_type varchar(60),
  entity_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (action_id, step)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_mcp_action_steps_tenant ON mcp_action_steps (tenant_id);
--> statement-breakpoint
INSERT INTO mcp_connections (id, tenant_id, company_id, needs_confirm, confirmed_at)
SELECT DISTINCT ON (u.id) u.id, k.tenant_id, k.allowed_companies::uuid, false, now()
FROM users u
JOIN api_keys k ON k.user_id = u.id
WHERE u.user_type = 'agent'
  AND k.allowed_companies ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
ORDER BY u.id, k.created_at DESC
ON CONFLICT (id) DO NOTHING;
