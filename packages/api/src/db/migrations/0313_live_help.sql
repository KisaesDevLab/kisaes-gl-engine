-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Live Help (Build Plans/LIVE_HELP_PLAN.md, owner Q&A 2026-12-18): a client
-- company's user asks their firm for help; a firm staff member joins from
-- Firm -> Help and sees the user's screen through the existing screen-share
-- engine. Additive only:
--   firm_help_settings   one row per firm; no row = Help off
--   help_requests        the queue and the Firm -> Help log (kept 365 days)
--   share_sessions.origin               'share' (Share screen) or 'help'
--   share_session_participants.approved_via
--                        'client' (the sharer clicked Approve) or
--                        'help_request' (asking for help was the consent)
-- help_requests points at its share session; the session does not point
-- back, so the 365-day purge of help_requests never touches the share audit.

CREATE TABLE IF NOT EXISTS firm_help_settings (
  firm_id uuid PRIMARY KEY REFERENCES firms(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  time_zone varchar(64) NOT NULL DEFAULT 'UTC',
  weekly_hours jsonb NOT NULL DEFAULT '{}'::jsonb,
  closed_dates date[] NOT NULL DEFAULT '{}',
  contact_phone varchar(40),
  contact_email varchar(255),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS help_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id uuid NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  requester_user_id uuid NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'active', 'ended', 'expired', 'cancelled')),
  share_session_id uuid REFERENCES share_sessions(id) ON DELETE SET NULL,
  page_path varchar(200),
  created_at timestamptz NOT NULL DEFAULT now(),
  realerted_at timestamptz,
  answered_by_user_id uuid,
  answered_at timestamptz,
  colleague_user_id uuid,
  ended_at timestamptz,
  end_reason varchar(40),
  callback_note varchar(500),
  callback_at timestamptz,
  callback_done_by_user_id uuid,
  callback_done_at timestamptz
);

CREATE INDEX IF NOT EXISTS help_requests_firm_created_idx ON help_requests (firm_id, created_at DESC);
CREATE INDEX IF NOT EXISTS help_requests_open_idx ON help_requests (firm_id, status) WHERE status IN ('waiting', 'active');
-- One open request per user.
CREATE UNIQUE INDEX IF NOT EXISTS help_requests_one_open_idx ON help_requests (requester_user_id) WHERE status IN ('waiting', 'active');

ALTER TABLE share_sessions ADD COLUMN IF NOT EXISTS origin varchar(10) NOT NULL DEFAULT 'share'
  CHECK (origin IN ('share', 'help'));
ALTER TABLE share_session_participants ADD COLUMN IF NOT EXISTS approved_via varchar(16)
  CHECK (approved_via IN ('client', 'help_request'));
