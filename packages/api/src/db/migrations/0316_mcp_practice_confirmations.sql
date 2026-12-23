-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- MCP Practice tools (owner Q&A 2026-12-23). Two tables:
--   mcp_confirmations  the one-time code between a posting or sending tool's
--                      preview and its confirmed call. Only the code's
--                      SHA-256 is stored, bound to the person, credential,
--                      tool, company, arguments and previewed state. Lives
--                      10 minutes, used once.
--   mcp_daily_counts   how many times a person did a capped thing on a UTC
--                      day (messages to clients per company, new clients).
-- company_id is NULL for a tool that runs in no client; tenant_id follows it.
-- Install-local: never part of a tenant archive, and removed with the
-- person, tenant or company. New tables only: additive.

CREATE TABLE IF NOT EXISTS mcp_confirmations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash char(64) NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  principal varchar(120) NOT NULL,
  tool_name varchar(100) NOT NULL,
  args_hash char(64) NOT NULL,
  state_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_mcp_confirmations_expires ON mcp_confirmations (expires_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_daily_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  purpose varchar(40) NOT NULL,
  day date NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_mcp_daily_counts
  ON mcp_daily_counts (user_id, purpose, day, COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid));
