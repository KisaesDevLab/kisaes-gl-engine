-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0293 (U-300, mcp-store-v1). The code that reads these tables
-- must be rolled back with it. Under the older engine (agent-allow-list-v1)
-- every live, bound connection works with no switches, so this fails closed
-- first: every agent key is turned off (connect again after upgrading).
-- LOST: the MCP switches, the Activity rows and the step ledger (the audit
-- rows of every change stay).
UPDATE api_keys SET is_active = false
  WHERE user_id IN (SELECT id FROM users WHERE user_type = 'agent');
--> statement-breakpoint
DROP TABLE IF EXISTS mcp_action_steps;
--> statement-breakpoint
DROP TABLE IF EXISTS mcp_actions;
--> statement-breakpoint
DROP TABLE IF EXISTS mcp_connections;
--> statement-breakpoint
DROP TABLE IF EXISTS mcp_settings;
