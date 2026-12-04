-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0304_firm_rule_suggestions. Lost: each firm's suggestion
-- thresholds (back to the defaults) and its dismissed suggestions (they show
-- again). The code that reads the tables must be rolled back too.

DROP TABLE IF EXISTS firm_rule_suggestion_dismissals;
DROP TABLE IF EXISTS firm_rule_suggestion_settings;
