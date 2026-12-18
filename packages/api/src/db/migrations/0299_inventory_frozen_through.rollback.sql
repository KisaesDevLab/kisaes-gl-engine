-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0299 (U-311, imports-inventory-freeze-v1). Roll back the code
-- that reads the column along with it. Stock dated inside imported history is
-- then refused only by the closing date, so set the closing date to the
-- import's last date before rolling back if the imported opening stock must
-- stay fixed.
ALTER TABLE companies DROP COLUMN IF EXISTS inventory_frozen_through;
