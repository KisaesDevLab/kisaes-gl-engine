-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- The Close Review check "1099 vendor over threshold w/o W-9" was seeded
-- (0068) with a fixed thresholdAmount of 600. Payments made from 2026 on
-- have a $2,000 general 1099 threshold, which the 1099 Center already uses
-- (general1099Threshold / a company's NEC-1 override), so the check flagged
-- vendors at $600 that the Center calls under the floor. The seeded default
-- is dropped: with no thresholdAmount the handler uses the year's figure.
-- A firm's own setting (check_params_overrides) still wins. Data only, one
-- row of the registry; no table or column changes.
UPDATE check_registry
SET default_params = default_params - 'thresholdAmount'
WHERE check_key = 'vendor_1099_threshold_no_w9'
  AND default_params ->> 'thresholdAmount' = '600';
