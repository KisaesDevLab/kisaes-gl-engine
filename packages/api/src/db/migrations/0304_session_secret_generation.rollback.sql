-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0304 (session-secret-generation-v1). LOST: which signing
-- secret each session was issued under; every session then refreshes as
-- before, whatever secret it came from. Roll the code back too (it writes
-- the column).
ALTER TABLE sessions DROP COLUMN IF EXISTS secret_fp;
