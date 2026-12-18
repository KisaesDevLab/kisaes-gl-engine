-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0307 (group items, item-groups-v1). The code that reads the
-- table and columns must be rolled back with it. Amounts and the ledger are
-- untouched: a group's member lines stay as ordinary lines with their
-- amounts. LOST: the group marks on sales lines (key, role, group quantity
-- and the print choice), group members and the print default. A group
-- header line (a $0 line) loses its 'group' price source, so the old code
-- neither prints it nor reads it as a subtotal; group items become service
-- items (no price) before the item kind CHECK is narrowed again.

ALTER TABLE journal_lines DROP CONSTRAINT IF EXISTS journal_lines_group_header_ck;
--> statement-breakpoint
ALTER TABLE journal_lines DROP CONSTRAINT IF EXISTS journal_lines_group_role_ck;
--> statement-breakpoint
UPDATE journal_lines SET unit_price_source = NULL WHERE unit_price_source = 'group';
--> statement-breakpoint
ALTER TABLE journal_lines DROP COLUMN IF EXISTS group_print_members;
--> statement-breakpoint
ALTER TABLE journal_lines DROP COLUMN IF EXISTS group_quantity;
--> statement-breakpoint
ALTER TABLE journal_lines DROP COLUMN IF EXISTS group_role;
--> statement-breakpoint
ALTER TABLE journal_lines DROP COLUMN IF EXISTS group_key;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_child ON item_group_members;
--> statement-breakpoint
DROP TABLE IF EXISTS item_group_members;
--> statement-breakpoint
UPDATE items SET item_type = 'service' WHERE item_type = 'group';
--> statement-breakpoint
ALTER TABLE items DROP COLUMN IF EXISTS print_members;
--> statement-breakpoint
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_item_type_ck;
--> statement-breakpoint
ALTER TABLE items ADD CONSTRAINT items_item_type_ck
  CHECK (item_type IN ('service', 'non_inventory', 'other_charge', 'discount', 'subtotal', 'inventory_part'));
