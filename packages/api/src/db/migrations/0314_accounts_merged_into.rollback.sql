-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0314_accounts_merged_into. Lost: which accounts were merged
-- and into which account; merged accounts stay inactive, and posting to
-- them is no longer refused. The code that reads the column must be rolled
-- back too.

DROP INDEX IF EXISTS idx_accounts_merged_into;
ALTER TABLE accounts DROP COLUMN IF EXISTS merged_into_id;
