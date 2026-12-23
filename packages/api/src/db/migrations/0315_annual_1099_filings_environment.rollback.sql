-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0315_annual_1099_filings_environment. Lost: which Tax1099
-- environment (sandbox or production) each e-filed row went to; the audit
-- log still has it (entity type tax1099_submission). The code that reads the
-- column (the resubmit guard in tax1099.service) must be rolled back too.

ALTER TABLE annual_1099_filings DROP COLUMN IF EXISTS environment;
