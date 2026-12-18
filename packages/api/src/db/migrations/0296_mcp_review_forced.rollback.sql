-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0296 (PR-A3). The code that reads the column must be rolled
-- back with it.
-- LOST: why a waiting change was forced to wait (its propose audit row keeps
-- the reason as reviewForced).
ALTER TABLE mcp_actions DROP COLUMN IF EXISTS review_forced;
