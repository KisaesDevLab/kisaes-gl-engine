-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Form layouts v2 (U-340 form-layouts-v2, ClientLedger P47b).
--
-- 1. invoice_templates.form_type: which kind of form a layout prints
--    (invoice, sales_receipt, credit_memo, statement). Every existing row is
--    an invoice layout ('invoice'), as before.
-- 2. invoice_templates.design (jsonb, NULL = the standard form, printed from
--    the U-130 columns as before): title, header details, ordered and renamed
--    columns, custom fields by definition id, logo position, accent, font
--    and nudge (shared/src/schemas/form-layouts.ts, version 1).
-- 3. One default per company and form type: the U-130 one-default index is
--    replaced by one over (tenant_id, company_id, form_type). Every existing
--    default is an invoice layout, so the new index holds at once.
-- 4. customer_statements.layout_id (uuid, NULL = the company's statement
--    default): the layout a statement run chose. Soft reference (no FK),
--    like transactions.invoice_layout_id.
--
-- Additive; idempotent. Ordering: after 0304. Rollback:
-- 0305_form_layouts.rollback.sql.

ALTER TABLE invoice_templates ADD COLUMN IF NOT EXISTS form_type varchar(20) NOT NULL DEFAULT 'invoice';
--> statement-breakpoint
ALTER TABLE invoice_templates ADD COLUMN IF NOT EXISTS design jsonb;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_templates_company_form_default
  ON invoice_templates (tenant_id, company_id, form_type) WHERE is_default IS TRUE AND company_id IS NOT NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS uq_invoice_templates_company_default;
--> statement-breakpoint
ALTER TABLE customer_statements ADD COLUMN IF NOT EXISTS layout_id uuid;
