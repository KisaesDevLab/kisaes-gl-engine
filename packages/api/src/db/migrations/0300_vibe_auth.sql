-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Single sign-on tables for a host sign-in extension (services/auth-extension.ts;
-- MyBooks: Vibe Auth). The engine never reads them; they sit empty on every
-- install that doesn't turn single sign-on on (ClientLedger desktop included).
-- Install-wide (no tenant): a firm's identity provider spans the install.
-- Additive only.
--
-- auth_identities / auth_settings / auth_revocations: the shape the
-- @kisaesdevlab/vibe-auth client package expects (its sql/auth_identities.sql).
-- auth_sessions_oidc: which identity-provider sign-in a MyBooks session
-- chain (sessions.chain_id, the access token's `sid`) came from, so
-- sign-out and back-channel logout can find it.

CREATE TABLE IF NOT EXISTS auth_identities (
  id              BIGSERIAL PRIMARY KEY,
  user_id         TEXT NOT NULL,
  issuer          TEXT NOT NULL,
  subject         TEXT NOT NULL,
  email           TEXT,
  email_verified  BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT auth_identities_issuer_subject_uq UNIQUE (issuer, subject)
);
CREATE INDEX IF NOT EXISTS auth_identities_user_id_idx ON auth_identities (user_id);

CREATE TABLE IF NOT EXISTS auth_settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_revocations (
  subject_key    TEXT PRIMARY KEY,
  revoked_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_until  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_revocations_until_idx ON auth_revocations (revoked_until);

CREATE TABLE IF NOT EXISTS auth_sessions_oidc (
  sid         TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  issuer      TEXT NOT NULL,
  subject     TEXT NOT NULL,
  oidc_sid    TEXT,
  id_token    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_sessions_oidc_user_idx ON auth_sessions_oidc (user_id);
CREATE INDEX IF NOT EXISTS auth_sessions_oidc_identity_idx ON auth_sessions_oidc (issuer, subject);
CREATE INDEX IF NOT EXISTS auth_sessions_oidc_oidc_sid_idx ON auth_sessions_oidc (oidc_sid);
