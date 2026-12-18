-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- U-302 (ClientLedger A11, mcp-undo-v1): which recorded entities of an AI
-- connection change were reversed, and how.
--   kind 'compensation'  the agent reversed its own committed step while the
--                        change was still applying (it failed part way);
--   kind 'undo'          a person undid a done change from Activity.
-- One row per (action, step, entity); written in the reversal's own posting
-- transaction (or just after its 2xx when the reversal never posts). A step
-- that recorded no entity id (a set-semantics step) uses the nil uuid.
-- Tenant-scoped job bookkeeping like mcp_action_steps (never in archives).
-- Additive only.

CREATE TABLE IF NOT EXISTS mcp_action_reversals (
  action_id uuid NOT NULL REFERENCES mcp_actions(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  step integer NOT NULL,
  entity_id uuid NOT NULL,
  kind varchar(20) NOT NULL CHECK (kind IN ('compensation', 'undo')),
  route varchar(200) NOT NULL,
  reversed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (action_id, step, entity_id, kind)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_mcp_action_reversals_tenant ON mcp_action_reversals (tenant_id);
