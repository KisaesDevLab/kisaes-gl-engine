-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Simple Mode (simple-mode-v1; U-343, shared by MyBooks Online and
-- ClientLedger ADD-13). companies.simple_mode: a per-company switch that
-- turns the company into a plain money-in / money-out bookkeeper for its
-- business users. The engine stores it, returns it on the company and its
-- settings, and switches the company to cash basis when it is turned on;
-- which callers it restricts is the host's policy (U-344).
--
-- NOT NULL with a constant default, so PostgreSQL 11+ adds it without a
-- rewrite and every existing company reads false (nothing changes).
--
-- Additive only. Ordering: after 0308. Rollback: 0309_simple_mode.rollback.sql.

ALTER TABLE companies ADD COLUMN IF NOT EXISTS simple_mode boolean NOT NULL DEFAULT false;
