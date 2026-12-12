-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Custom fields (custom-fields-v1; ClientLedger U-338).
--
-- custom_fields: a company's own fields for customers, vendors, items and
-- form lines (applies_to), of a kind (text, number, date, yes_no, choice),
-- with a pick-list for choice fields, the line forms a line field shows on,
-- an order and an archive flag. Soft references (no FK), like price_levels.
--
-- custom_values jsonb on contacts, items and journal_lines: the values,
-- keyed by custom_fields.id (numbers and dates as strings, yes/no as
-- booleans). Nullable with no default, so PostgreSQL 11+ adds them without
-- a table rewrite and existing rows read as "no values".
--
-- Record stamps and the change feed (U-291, U-294) cover custom_fields like
-- every list table: the triggers run only on desktop connections
-- (mybooks.desktop = on), so the server appliance pays nothing.
--
-- Additive only. Ordering: after 0304. Rollback: 0305_custom_fields.rollback.sql.

CREATE TABLE IF NOT EXISTS custom_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid,
  applies_to varchar(20) NOT NULL
    CONSTRAINT custom_fields_applies_to_ck CHECK (applies_to IN ('customer', 'vendor', 'item', 'line')),
  name varchar(60) NOT NULL,
  kind varchar(20) NOT NULL
    CONSTRAINT custom_fields_kind_ck CHECK (kind IN ('text', 'number', 'date', 'yes_no', 'choice')),
  choices jsonb,
  line_forms jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  is_archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_custom_fields_tenant ON custom_fields (tenant_id, company_id, applies_to);
--> statement-breakpoint
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS custom_values jsonb;
--> statement-breakpoint
ALTER TABLE items ADD COLUMN IF NOT EXISTS custom_values jsonb;
--> statement-breakpoint
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS custom_values jsonb;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp ON custom_fields;
--> statement-breakpoint
CREATE TRIGGER mybooks_stamp BEFORE UPDATE ON custom_fields FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_stamp_header();
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_ins ON custom_fields;
--> statement-breakpoint
CREATE TRIGGER mybooks_stamp_ins BEFORE INSERT ON custom_fields FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_stamp_insert();
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_feed ON custom_fields;
--> statement-breakpoint
CREATE TRIGGER mybooks_feed AFTER INSERT OR UPDATE OR DELETE ON custom_fields FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_feed();
