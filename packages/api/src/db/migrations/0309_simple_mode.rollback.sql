-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0309 (simple-mode-v1). The code that reads the column must be
-- rolled back with it. Lost: which companies had Simple Mode on. Their
-- accounting method stays as it is (cash, if Simple Mode set it). Amounts
-- and the ledger are untouched.

ALTER TABLE companies DROP COLUMN IF EXISTS simple_mode;
