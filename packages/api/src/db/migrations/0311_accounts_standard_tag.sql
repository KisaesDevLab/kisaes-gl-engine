-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Standard account tags: an everyday account the starter charts share
-- (Utilities, Office Supplies, Bank Service Charges, ...), so a Global
-- rule written at one client finds the same account at another client
-- that has no mapping for it. The vocabulary lives in
-- packages/shared/src/constants/standard-account-tags.ts.
--
-- A new column rather than system_tag: across the engine any system_tag
-- means "an account the app relies on" (review, import adoption, Plaid
-- mapping and the settings role filter all read it that way), so tagging
-- everyday accounts with it would change how those accounts behave.
--
-- Set only when a chart is created from a template; existing charts are
-- not backfilled. Nullable, no default: additive.

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS standard_tag varchar(50);
CREATE INDEX IF NOT EXISTS idx_accounts_standard_tag ON accounts (tenant_id, standard_tag);
