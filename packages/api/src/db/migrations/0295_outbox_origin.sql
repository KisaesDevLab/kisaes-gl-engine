-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- A11 security review 2 (SF1): an Outbox message queued by an AI connection
-- says so. origin and action_id mirror audit_log (0292): origin
-- 'mcp:<connection id>' and the agent action the message was queued in.
-- Both null for a message a person queued (every existing row).
-- Additive only; rollback in 0295_outbox_origin.rollback.sql.

ALTER TABLE form_email_queue ADD COLUMN IF NOT EXISTS origin varchar(80);
--> statement-breakpoint
ALTER TABLE form_email_queue ADD COLUMN IF NOT EXISTS action_id uuid;
--> statement-breakpoint
ALTER TABLE customer_statement_email_queue ADD COLUMN IF NOT EXISTS origin varchar(80);
--> statement-breakpoint
ALTER TABLE customer_statement_email_queue ADD COLUMN IF NOT EXISTS action_id uuid;
