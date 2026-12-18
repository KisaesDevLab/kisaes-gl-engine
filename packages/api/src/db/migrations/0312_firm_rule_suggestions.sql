-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Suggested Global rules (owner Q&A 2026-12-03/04): a firm-level analysis
-- of how its clients code the same bank payee, run on demand from
-- Firm -> Rules. Two firm-keyed tables:
--   firm_rule_suggestion_settings   the firm's thresholds (one row per firm;
--                                   no row = the defaults below)
--   firm_rule_suggestion_dismissals a suggestion a firm admin hid, keyed by
--                                   its payee text and account identity so it
--                                   stays hidden when the analysis runs again
-- New tables only: additive.

CREATE TABLE IF NOT EXISTS firm_rule_suggestion_settings (
  firm_id uuid PRIMARY KEY REFERENCES firms(id) ON DELETE CASCADE,
  min_clients integer NOT NULL DEFAULT 5 CHECK (min_clients BETWEEN 2 AND 50),
  months integer NOT NULL DEFAULT 12 CHECK (months BETWEEN 1 AND 36),
  min_lines integer NOT NULL DEFAULT 3 CHECK (min_lines BETWEEN 1 AND 50),
  agreement_pct integer NOT NULL DEFAULT 80 CHECK (agreement_pct BETWEEN 50 AND 100),
  name_match_pct integer NOT NULL DEFAULT 70 CHECK (name_match_pct BETWEEN 50 AND 100),
  min_amount decimal(19,4) NOT NULL DEFAULT 5 CHECK (min_amount >= 0 AND min_amount <= 1000000),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS firm_rule_suggestion_dismissals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id uuid NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
  key_text varchar(100) NOT NULL,
  account_key varchar(200) NOT NULL,
  dismissed_by uuid,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uniq_firm_rule_suggestion_dismissal UNIQUE (firm_id, key_text, account_key)
);
