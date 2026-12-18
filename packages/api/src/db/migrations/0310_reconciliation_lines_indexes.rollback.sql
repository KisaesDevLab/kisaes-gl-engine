-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0310. Drops the two indexes; no data changes.

DROP INDEX IF EXISTS idx_recon_lines_journal_line;
DROP INDEX IF EXISTS idx_recon_lines_reconciliation;
