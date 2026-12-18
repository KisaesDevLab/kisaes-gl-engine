-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0295 (A11 security review 2, SF1). The code that reads the
-- columns must be rolled back with it.
-- LOST: which Outbox messages an AI connection queued (the audit rows of
-- each queue keep origin and action_id).
ALTER TABLE customer_statement_email_queue DROP COLUMN IF EXISTS action_id;
ALTER TABLE customer_statement_email_queue DROP COLUMN IF EXISTS origin;
ALTER TABLE form_email_queue DROP COLUMN IF EXISTS action_id;
ALTER TABLE form_email_queue DROP COLUMN IF EXISTS origin;
