-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0317 (portal-reset-v1). LOST: which firm the install is linked
-- to and any open request; the main Admin turns the feature on again. The
-- recovery key is not affected.
DROP TABLE IF EXISTS desktop_portal_reset;
