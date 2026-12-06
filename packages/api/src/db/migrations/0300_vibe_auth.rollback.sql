-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0300 (single sign-on tables). Turn single sign-on off first;
-- the identity links and settings are lost, so users sign in with their
-- MyBooks password, passkey or magic link until it is set up again.
DROP TABLE IF EXISTS auth_sessions_oidc;
DROP TABLE IF EXISTS auth_revocations;
DROP TABLE IF EXISTS auth_settings;
DROP TABLE IF EXISTS auth_identities;
