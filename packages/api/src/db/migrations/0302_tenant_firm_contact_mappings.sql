-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Global-rule ranked matching — per-client vendor mappings for global_firm
-- rules, the vendor twin of 0237_tenant_firm_account_mappings.
--
-- A global rule's set_vendor target is a contact id from the client the
-- rule was written on (the "source contact"). Until now the resolver found
-- the target client's vendor by the source's exact display name, creating
-- it when missing. When a firm admin promotes a rule to Global, they now
-- review each client's vendors ranked by a fuzzy match and confirm one;
-- this table records that choice per (firm, client). The resolver reads it
-- before the exact-name find-or-create, which stays the fallback.
--
-- Additive only: one new table. Rollback:
-- 0302_tenant_firm_contact_mappings.rollback.sql.

CREATE TABLE IF NOT EXISTS tenant_firm_contact_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id uuid NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_tfcm_firm_tenant_source
  ON tenant_firm_contact_mappings (firm_id, tenant_id, source_contact_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_tfcm_tenant
  ON tenant_firm_contact_mappings (tenant_id);
