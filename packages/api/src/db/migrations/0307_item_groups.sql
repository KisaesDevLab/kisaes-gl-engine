-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- migration-policy: non-additive-exception
--
-- Group items (item-groups-v1; ClientLedger U-339).
--
-- 1. items.item_type adds 'group'. items_item_type_ck is widened (dropped and
--    re-added with the extra value in this file); every existing row
--    satisfies the new rule. The marker above is needed because the policy
--    check treats any constraint replacement as non-additive (the 0258
--    precedent); tenant-portability/compat.ts WIDENED_CHECKS records it.
-- 2. items.print_members: a group item's default for new sales lines (print
--    the members, or one line). NULL on other kinds.
-- 3. item_group_members: a group's members in position order (at most 50,
--    one level; the service enforces both), each with its quantity per one
--    of the group. group_item_id is ON DELETE CASCADE, member_item_id ON
--    DELETE RESTRICT (an item can't be deleted while it is a member). Record
--    stamps (U-291): a member row moves its group item's stamp, desktop
--    connections only, so the server appliance pays nothing.
-- 4. journal_lines group columns: group_key smallint, group_role ('header' |
--    'member'), and on the header group_quantity (18,4) and
--    group_print_members. journal_lines_group_header_ck ties a header to
--    unit_price_source 'group' both ways, so no writer can store a header
--    without its kind (or the kind without a header). Nullable with no
--    default, so PostgreSQL 11+ adds them without a rewrite. The CHECKs are
--    added NOT VALID and validated after (the 0252 form): every existing row
--    has NULL group columns and no 'group' price source.
--
-- Additive otherwise. Ordering: after 0306. Rollback: 0307_item_groups.rollback.sql.

ALTER TABLE items ADD COLUMN IF NOT EXISTS print_members boolean;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'items_item_type_ck' AND pg_get_constraintdef(oid) NOT LIKE '%''group''%'
  ) THEN
    ALTER TABLE items DROP CONSTRAINT items_item_type_ck;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'items_item_type_ck') THEN
    ALTER TABLE items ADD CONSTRAINT items_item_type_ck
      CHECK (item_type IN ('service', 'non_inventory', 'other_charge', 'discount', 'subtotal', 'inventory_part', 'group'));
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS item_group_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  group_item_id uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  member_item_id uuid NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
  quantity numeric(12,4) NOT NULL CONSTRAINT item_group_members_quantity_ck CHECK (quantity > 0),
  position integer NOT NULL CONSTRAINT item_group_members_position_ck CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT item_group_members_not_self_ck CHECK (group_item_id <> member_item_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_item_group_members_group_position ON item_group_members (group_item_id, position);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_item_group_members_member ON item_group_members (member_item_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_item_group_members_tenant ON item_group_members (tenant_id);
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_child ON item_group_members;
--> statement-breakpoint
CREATE TRIGGER mybooks_stamp_child AFTER INSERT OR UPDATE OR DELETE ON item_group_members FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_stamp_child('items', 'group_item_id');
--> statement-breakpoint
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS group_key smallint;
--> statement-breakpoint
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS group_role varchar(10);
--> statement-breakpoint
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS group_quantity numeric(18,4);
--> statement-breakpoint
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS group_print_members boolean;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'journal_lines_group_role_ck') THEN
    ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_group_role_ck CHECK (
      (group_role IS NULL AND group_key IS NULL AND group_quantity IS NULL AND group_print_members IS NULL)
      OR (group_role = 'member' AND group_key BETWEEN 1 AND 32767 AND group_quantity IS NULL AND group_print_members IS NULL)
      OR (group_role = 'header' AND group_key BETWEEN 1 AND 32767 AND group_quantity > 0 AND group_print_members IS NOT NULL)
    ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'journal_lines_group_header_ck') THEN
    ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_group_header_ck
      CHECK ((group_role IS NOT DISTINCT FROM 'header') = (unit_price_source IS NOT DISTINCT FROM 'group')) NOT VALID;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE journal_lines VALIDATE CONSTRAINT journal_lines_group_role_ck;
--> statement-breakpoint
ALTER TABLE journal_lines VALIDATE CONSTRAINT journal_lines_group_header_ck;
