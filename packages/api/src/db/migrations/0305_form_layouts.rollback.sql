-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0305 (form layouts v2, U-340). The code that reads the columns
-- must be rolled back with it. LOST: every design (title, order, labels,
-- header details, logo position, font, nudge; invoice layouts keep their
-- U-130 columns, accent and the show-terms / show-P.O. / ship-to options,
-- which the engine kept in step with the design), which kind of form a layout
-- is for, and the layout each statement run chose. Sales receipt, credit memo
-- and statement layouts are archived and lose their default first, so the
-- old code neither offers them as invoice layouts nor finds two defaults;
-- documents that name one keep printing with it (an archived layout still
-- prints).

UPDATE invoice_templates SET is_default = false, is_archived = true
  WHERE form_type IS DISTINCT FROM 'invoice';
--> statement-breakpoint
DROP INDEX IF EXISTS uq_invoice_templates_company_form_default;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_templates_company_default
  ON invoice_templates (tenant_id, company_id) WHERE is_default IS TRUE AND company_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE invoice_templates DROP COLUMN IF EXISTS design;
--> statement-breakpoint
ALTER TABLE invoice_templates DROP COLUMN IF EXISTS form_type;
--> statement-breakpoint
ALTER TABLE customer_statements DROP COLUMN IF EXISTS layout_id;
