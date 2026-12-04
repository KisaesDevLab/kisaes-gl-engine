// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, integer, decimal, varchar, timestamp, unique } from 'drizzle-orm/pg-core';
import { firms } from './firms.js';

// Suggested Global rules (migration 0304). The firm's thresholds; no row
// means the defaults (RULE_SUGGESTION_DEFAULTS in @kis-books/shared).
export const firmRuleSuggestionSettings = pgTable('firm_rule_suggestion_settings', {
  firmId: uuid('firm_id').primaryKey().references(() => firms.id, { onDelete: 'cascade' }),
  minClients: integer('min_clients').notNull().default(5),
  months: integer('months').notNull().default(12),
  minLines: integer('min_lines').notNull().default(3),
  agreementPct: integer('agreement_pct').notNull().default(80),
  nameMatchPct: integer('name_match_pct').notNull().default(70),
  minAmount: decimal('min_amount', { precision: 19, scale: 4 }).notNull().default('5'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// A suggestion a firm admin hid. Keyed by the payee text and the account
// identity (not a row id), so it stays hidden when the analysis runs again.
export const firmRuleSuggestionDismissals = pgTable('firm_rule_suggestion_dismissals', {
  id: uuid('id').primaryKey().defaultRandom(),
  firmId: uuid('firm_id').notNull().references(() => firms.id, { onDelete: 'cascade' }),
  keyText: varchar('key_text', { length: 100 }).notNull(),
  accountKey: varchar('account_key', { length: 200 }).notNull(),
  dismissedBy: uuid('dismissed_by'),
  dismissedAt: timestamp('dismissed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uniqDismissal: unique('uniq_firm_rule_suggestion_dismissal').on(t.firmId, t.keyText, t.accountKey),
}));
