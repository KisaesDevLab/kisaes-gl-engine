-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Merged accounts (account-merge-guard-v1, U-356). An account merge
-- (account-merge-v1, U-31) moves every reference from the source account to
-- the kept one and makes the source inactive. Until now nothing recorded
-- that the source was merged, so a form opened before the merge (another
-- workstation, a LAN client) could still post to it afterwards. The merge
-- now sets merged_into_id to the kept account; posting and the other writers
-- that save an account reference refuse a merged account with 409
-- ACCOUNT_MERGED, and it can not be made active again.
--
-- A soft reference to accounts(id) in the same tenant, like
-- accounts.parent_id: no FOREIGN KEY, because tenant import inserts accounts
-- in archive order and a self-referencing key would need the kept account
-- first. The merge writes it only with an account of the same tenant, and
-- re-points it (account-merge-refs.ts) when the kept account is merged on.
--
-- Nullable, no default, no backfill: accounts merged before this migration
-- stay inactive without the marker (merge them again to set it). Additive.

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS merged_into_id uuid;
CREATE INDEX IF NOT EXISTS idx_accounts_merged_into ON accounts (tenant_id, merged_into_id) WHERE merged_into_id IS NOT NULL;
