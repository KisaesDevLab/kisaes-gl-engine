-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- session-secret-generation-v1 (ClientLedger P37, Q-P37fb4): a session row
-- records which signing secret it was issued under.
--
-- secret_fp: HMAC-SHA256(JWT_SECRET, fixed label), hex. A refresh whose row
-- holds another secret's fingerprint is refused (the row is spent), so after
-- JWT_SECRET changes (desktop: after a full database restore) a refresh token
-- from before the change, whose row came back with the restore, no longer
-- works. The secret itself is never stored. Where JWT_SECRET never changes
-- (the server) every row matches and nothing changes.
--
-- NULL: rows from before this migration. They still refresh, and the rotated
-- row carries the fingerprint (upgraded on first use). Additive only.
-- Rollback: 0304_session_secret_generation.rollback.sql.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS secret_fp varchar(64);
