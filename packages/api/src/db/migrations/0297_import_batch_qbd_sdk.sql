-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- migration-policy: non-additive-exception
--
-- U-274 (imports-sdk-v1; ClientLedger P35.1): import batches of kind
-- 'qbd_sdk', a package read through the QuickBooks Desktop SDK and staged
-- in chunks (POST /imports/batches/:id/stage) instead of uploaded as files.
-- import_batches_kind_chk is widened (dropped and re-added with the extra
-- value in this file); every existing row satisfies the new rule. The marker
-- above is needed because the policy check treats any constraint
-- replacement as non-additive; no data changes. Idempotent: the check is
-- replaced only while it lacks 'qbd_sdk'. Locking: a brief ACCESS EXCLUSIVE
-- on import_batches (a small table) while the CHECK is re-validated.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'import_batches_kind_chk' AND pg_get_constraintdef(oid) NOT LIKE '%qbd_sdk%'
  ) THEN
    ALTER TABLE import_batches DROP CONSTRAINT import_batches_kind_chk;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_batches_kind_chk') THEN
    ALTER TABLE import_batches ADD CONSTRAINT import_batches_kind_chk
      CHECK (kind IN ('conversion', 'single', 'transactions', 'qbd_sdk'));
  END IF;
END $$;
