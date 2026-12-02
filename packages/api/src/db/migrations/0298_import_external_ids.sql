-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- U-275 (import-external-ids-v1; ClientLedger P35.1): the external ID map of
-- imports. One row per (company, source system, source scope, source type,
-- source id) -> the record an import created or matched for it (entity_kind
-- names the table: account, contact, item, tag, tag_group, transaction;
-- entity_id has no foreign key, as it is polymorphic). import_batch_id is the
-- batch that wrote the row; an undo of that batch deletes it, and an undo
-- that deletes the record deletes every row naming it. A second import of
-- the same source scope finds its records here instead of creating them
-- again. Additive only: a new table and its indexes.
CREATE TABLE IF NOT EXISTS import_external_ids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  source_system varchar(30) NOT NULL,
  source_scope varchar(200) NOT NULL DEFAULT '',
  source_type varchar(40) NOT NULL,
  source_id varchar(100) NOT NULL,
  entity_kind varchar(20) NOT NULL,
  entity_id uuid NOT NULL,
  import_batch_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT import_external_ids_kind_chk CHECK (entity_kind IN ('account', 'contact', 'item', 'tag', 'tag_group', 'transaction'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_import_external_ids_key
  ON import_external_ids (company_id, source_system, source_scope, source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_import_external_ids_batch ON import_external_ids (import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_import_external_ids_entity ON import_external_ids (tenant_id, entity_id);
