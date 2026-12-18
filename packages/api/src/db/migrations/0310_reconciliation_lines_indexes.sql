-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Indexes on reconciliation_lines (MyBooks scaling review). The table had
-- only its primary key, so the account register, which looks up each
-- line's reconciliation, and every query by reconciliation scanned the
-- whole table. On a company with 500,000 journal lines a bank register page
-- went from about 690 ms to 450 ms and an expense register page from about
-- 380 ms to 115 ms (scale-bench.test.ts).
--
-- Additive only. Ordering: after 0309. Rollback:
-- 0310_reconciliation_lines_indexes.rollback.sql.

CREATE INDEX IF NOT EXISTS idx_recon_lines_journal_line ON reconciliation_lines (journal_line_id);
CREATE INDEX IF NOT EXISTS idx_recon_lines_reconciliation ON reconciliation_lines (reconciliation_id);
