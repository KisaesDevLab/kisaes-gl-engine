-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0297 (U-274, imports-sdk-v1). The code that writes kind
-- 'qbd_sdk' must be rolled back with it. Nothing is lost: while any
-- import_batches row has kind 'qbd_sdk' this rollback stops with a clear
-- message instead of deleting import records. Undo the committed ones, then
-- delete those batch rows (and their sessions) by hand before rolling back.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM import_batches WHERE kind = 'qbd_sdk' LIMIT 1) THEN
    RAISE EXCEPTION 'Rollback of 0297 stopped: import_batches holds QuickBooks Desktop SDK imports (kind qbd_sdk). Remove them first.';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE import_batches DROP CONSTRAINT IF EXISTS import_batches_kind_chk;
--> statement-breakpoint
ALTER TABLE import_batches ADD CONSTRAINT import_batches_kind_chk CHECK (kind IN ('conversion', 'single', 'transactions'));
