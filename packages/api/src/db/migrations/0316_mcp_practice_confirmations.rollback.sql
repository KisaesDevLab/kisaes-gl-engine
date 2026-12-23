-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0316_mcp_practice_confirmations. Lost: confirmation codes not
-- used yet (they live 10 minutes) and today's counts (the daily limits start
-- again). The code that reads the tables must be rolled back too.

DROP TABLE IF EXISTS mcp_daily_counts;
DROP TABLE IF EXISTS mcp_confirmations;
