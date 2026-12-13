-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Projects (projects-v1; ClientLedger U-35).
--
-- 1. project_types: a company's own list of project types (name, order,
--    active flag). A name is unique per company (case-insensitive).
-- 2. projects: a customer's projects, with name (unique per customer,
--    case-insensitive), status (not_started | in_progress | on_hold | done),
--    an optional type, start and end dates, an active flag and the import
--    batch that made it (history import, U-35). customer_id is a RESTRICT FK
--    to contacts, project_type_id a RESTRICT FK to project_types: a customer
--    or type that still has projects can't be deleted.
-- 3. project_id on transactions (a sales document's one project), on
--    journal_lines (every line; sales documents stamp the header project on
--    each) and on template_transaction_lines (0225 templates). Nullable with
--    no default, so PostgreSQL 11+ adds them without a rewrite. Their FKs to
--    projects are ON DELETE RESTRICT (a used project can't be deleted), added
--    NOT VALID and validated after (every existing row is NULL). No UPDATE of
--    journal_lines, so the 0144 gl_version_stamps triggers don't fire.
-- 4. A plain partial index on journal_lines.project_id for the project
--    reports and the in-use checks.
--
-- Record stamps and the change feed (U-291, U-294) cover both tables like
-- every list table: the triggers run only on desktop connections
-- (mybooks.desktop = on), so the server appliance pays nothing.
--
-- Additive only. Ordering: after 0307. Rollback: 0308_projects.rollback.sql.

CREATE TABLE IF NOT EXISTS project_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid,
  name varchar(60) NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_types_name ON project_types (tenant_id, COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid,
  customer_id uuid NOT NULL REFERENCES contacts(id) ON DELETE RESTRICT,
  name varchar(100) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'in_progress'
    CONSTRAINT projects_status_ck CHECK (status IN ('not_started', 'in_progress', 'on_hold', 'done')),
  project_type_id uuid REFERENCES project_types(id) ON DELETE RESTRICT,
  start_date date,
  end_date date,
  description text,
  is_active boolean NOT NULL DEFAULT true,
  import_batch_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT projects_dates_ck CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_customer_name ON projects (tenant_id, customer_id, lower(name));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_projects_tenant ON projects (tenant_id, company_id, is_active);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_projects_type ON projects (project_type_id) WHERE project_type_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS project_id uuid;
--> statement-breakpoint
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS project_id uuid;
--> statement-breakpoint
ALTER TABLE template_transaction_lines ADD COLUMN IF NOT EXISTS project_id uuid;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_project_fk') THEN
    ALTER TABLE transactions ADD CONSTRAINT transactions_project_fk
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'journal_lines_project_fk') THEN
    ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_project_fk
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_transaction_lines_project_fk') THEN
    ALTER TABLE template_transaction_lines ADD CONSTRAINT template_transaction_lines_project_fk
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT NOT VALID;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE transactions VALIDATE CONSTRAINT transactions_project_fk;
--> statement-breakpoint
ALTER TABLE journal_lines VALIDATE CONSTRAINT journal_lines_project_fk;
--> statement-breakpoint
ALTER TABLE template_transaction_lines VALIDATE CONSTRAINT template_transaction_lines_project_fk;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_journal_lines_project ON journal_lines (tenant_id, project_id) WHERE project_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_project ON transactions (project_id) WHERE project_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_template_transaction_lines_project ON template_transaction_lines (project_id) WHERE project_id IS NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp ON project_types;
--> statement-breakpoint
CREATE TRIGGER mybooks_stamp BEFORE UPDATE ON project_types FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_stamp_header();
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_ins ON project_types;
--> statement-breakpoint
CREATE TRIGGER mybooks_stamp_ins BEFORE INSERT ON project_types FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_stamp_insert();
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_feed ON project_types;
--> statement-breakpoint
CREATE TRIGGER mybooks_feed AFTER INSERT OR UPDATE OR DELETE ON project_types FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_feed();
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp ON projects;
--> statement-breakpoint
CREATE TRIGGER mybooks_stamp BEFORE UPDATE ON projects FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_stamp_header();
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_ins ON projects;
--> statement-breakpoint
CREATE TRIGGER mybooks_stamp_ins BEFORE INSERT ON projects FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_stamp_insert();
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_feed ON projects;
--> statement-breakpoint
CREATE TRIGGER mybooks_feed AFTER INSERT OR UPDATE OR DELETE ON projects FOR EACH ROW
  WHEN (current_setting('mybooks.desktop', true) = 'on') EXECUTE FUNCTION mybooks_feed();
