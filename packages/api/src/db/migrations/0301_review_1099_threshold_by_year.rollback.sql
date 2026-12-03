-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0301: the check's seeded threshold goes back to a fixed 600.
UPDATE check_registry
SET default_params = default_params || '{"thresholdAmount":600}'::jsonb
WHERE check_key = 'vendor_1099_threshold_no_w9'
  AND NOT (default_params ? 'thresholdAmount');
