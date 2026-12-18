-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0305 (custom fields, custom-fields-v1). The code that reads
-- the table and columns must be rolled back with it. Lost: the custom field
-- definitions and every custom value on customers, vendors, items and form
-- lines (they post nothing: amounts and the ledger are untouched).

DROP TRIGGER IF EXISTS mybooks_feed ON custom_fields;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_ins ON custom_fields;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp ON custom_fields;
--> statement-breakpoint
ALTER TABLE journal_lines DROP COLUMN IF EXISTS custom_values;
--> statement-breakpoint
ALTER TABLE items DROP COLUMN IF EXISTS custom_values;
--> statement-breakpoint
ALTER TABLE contacts DROP COLUMN IF EXISTS custom_values;
--> statement-breakpoint
DROP TABLE IF EXISTS custom_fields;
