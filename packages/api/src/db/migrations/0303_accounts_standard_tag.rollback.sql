-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0303_accounts_standard_tag. Lost: every account's standard
-- tag; Global rules then find another client's account only by mapping or
-- system tag. The code that reads the column must be rolled back too.

DROP INDEX IF EXISTS idx_accounts_standard_tag;
ALTER TABLE accounts DROP COLUMN IF EXISTS standard_tag;
