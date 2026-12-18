-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- ClientLedger PR-A3 (mcp-pra3-v1): why a proposal waits for a person even
-- though Require review is off for its classes. NULL when it does not (and on
-- every existing row); 'contact_email' (a contact email change) or
-- 'ai_created_contact' (pays or records a payable to a contact an AI
-- connection created and no person has saved since).
-- Additive only; rollback in 0296_mcp_review_forced.rollback.sql.

ALTER TABLE mcp_actions ADD COLUMN IF NOT EXISTS review_forced varchar(40);
