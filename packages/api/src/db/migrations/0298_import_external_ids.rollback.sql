-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0298 (U-275, import-external-ids-v1). The code that reads and
-- writes the map must be rolled back with it. The records imports created
-- stay; only the map from source ids to them is lost, so a later import of
-- the same source no longer recognises them (it would create them again).
DROP INDEX IF EXISTS idx_import_external_ids_entity;
DROP INDEX IF EXISTS idx_import_external_ids_batch;
DROP INDEX IF EXISTS ux_import_external_ids_key;
DROP TABLE IF EXISTS import_external_ids;
