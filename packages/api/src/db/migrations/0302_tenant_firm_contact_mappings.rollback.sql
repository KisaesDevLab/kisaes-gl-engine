-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0302_tenant_firm_contact_mappings. Lost: every per-client
-- vendor mapping for global rules; those rules go back to finding the
-- vendor by exact name (creating it when missing). The code that reads the
-- table must be rolled back too.

DROP TABLE IF EXISTS tenant_firm_contact_mappings;
