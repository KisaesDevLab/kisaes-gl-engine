-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0294 (U-302, mcp-undo-v1). The code that reads the table must
-- be rolled back with it. Rows still undoing or undo_partial stay so (the
-- older engine has no route for them; a person reverses by hand).
-- LOST: which entities were compensated or undone (the audit rows of every
-- reversal stay).
DROP TABLE IF EXISTS mcp_action_reversals;
