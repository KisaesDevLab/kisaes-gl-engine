-- Copyright 2026 Kisaes LLC
-- Licensed under the PolyForm Internal Use License 1.0.0.
-- See LICENSE and NOTICE.md for terms.
--
-- Rollback for 0308 (projects, projects-v1). The code that reads the tables
-- and columns must be rolled back with it. Lost: projects, project types and
-- the project of every transaction, line and template line. Amounts and the
-- ledger are untouched (a project only groups lines for reports).

DROP TRIGGER IF EXISTS mybooks_feed ON projects;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_ins ON projects;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp ON projects;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_feed ON project_types;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp_ins ON project_types;
--> statement-breakpoint
DROP TRIGGER IF EXISTS mybooks_stamp ON project_types;
--> statement-breakpoint
DROP INDEX IF EXISTS idx_template_transaction_lines_project;
--> statement-breakpoint
DROP INDEX IF EXISTS idx_transactions_project;
--> statement-breakpoint
DROP INDEX IF EXISTS idx_journal_lines_project;
--> statement-breakpoint
ALTER TABLE template_transaction_lines DROP CONSTRAINT IF EXISTS template_transaction_lines_project_fk;
--> statement-breakpoint
ALTER TABLE journal_lines DROP CONSTRAINT IF EXISTS journal_lines_project_fk;
--> statement-breakpoint
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_project_fk;
--> statement-breakpoint
ALTER TABLE template_transaction_lines DROP COLUMN IF EXISTS project_id;
--> statement-breakpoint
ALTER TABLE journal_lines DROP COLUMN IF EXISTS project_id;
--> statement-breakpoint
ALTER TABLE transactions DROP COLUMN IF EXISTS project_id;
--> statement-breakpoint
DROP TABLE IF EXISTS projects;
--> statement-breakpoint
DROP TABLE IF EXISTS project_types;
