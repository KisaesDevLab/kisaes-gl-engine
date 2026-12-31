-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- portal-reset-v1 (ClientLedger): resetting the main Admin's lost password
-- with a signed code from the firm's page. Additive: one table, one row at
-- most (id 1), written only in desktop mode.
--   user_id, firm_id, firm_name, linked_at   who turned it on, for which firm
--   request_hash         SHA-256 (hex) of the open request code; null = none.
--                        The code itself is never stored.
--   request_expires_at   when the open request ends (database clock)
-- Install-wide (no tenant). Never in tenant archives or system backups.
-- Rollback: 0317_desktop_portal_reset.rollback.sql.

CREATE TABLE IF NOT EXISTS desktop_portal_reset (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  user_id uuid NOT NULL,
  firm_id varchar(31) NOT NULL,
  firm_name varchar(200) NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  request_hash varchar(64),
  request_expires_at timestamptz
);
