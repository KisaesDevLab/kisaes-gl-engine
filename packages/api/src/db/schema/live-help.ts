// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Live Help (migration 0313). A firm's Help settings and its help requests:
// the Firm -> Help queue and log. A request owns one share session; screen
// contents are never stored.

import { pgTable, uuid, boolean, varchar, jsonb, date, timestamp, index } from 'drizzle-orm/pg-core';
import type { LiveHelpWeeklyHours } from '@kis-books/shared';
import { firms } from './firms.js';
import { tenants } from './auth.js';
import { shareSessions } from './share.js';

export const firmHelpSettings = pgTable('firm_help_settings', {
  firmId: uuid('firm_id').primaryKey().references(() => firms.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(false),
  timeZone: varchar('time_zone', { length: 64 }).notNull().default('UTC'),
  weeklyHours: jsonb('weekly_hours').$type<LiveHelpWeeklyHours>().notNull().default({}),
  closedDates: date('closed_dates').array().notNull().default([]),
  contactPhone: varchar('contact_phone', { length: 40 }),
  contactEmail: varchar('contact_email', { length: 255 }),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const helpRequests = pgTable('help_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  firmId: uuid('firm_id').notNull().references(() => firms.id, { onDelete: 'cascade' }),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  requesterUserId: uuid('requester_user_id').notNull(),
  status: varchar('status', { length: 16 }).notNull().default('waiting'),
  shareSessionId: uuid('share_session_id').references(() => shareSessions.id, { onDelete: 'set null' }),
  pagePath: varchar('page_path', { length: 200 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  realertedAt: timestamp('realerted_at', { withTimezone: true }),
  answeredByUserId: uuid('answered_by_user_id'),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
  colleagueUserId: uuid('colleague_user_id'),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  endReason: varchar('end_reason', { length: 40 }),
  callbackNote: varchar('callback_note', { length: 500 }),
  callbackAt: timestamp('callback_at', { withTimezone: true }),
  callbackDoneByUserId: uuid('callback_done_by_user_id'),
  callbackDoneAt: timestamp('callback_done_at', { withTimezone: true }),
}, (t) => ({
  firmCreatedIdx: index('help_requests_firm_created_idx').on(t.firmId, t.createdAt.desc()),
}));
