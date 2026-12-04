// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { firms } from './firms.js';
import { tenants } from './auth.js';
import { contacts } from './contacts.js';

// Per-client vendor mappings for global_firm rules (migration 0302), the
// vendor twin of tenant_firm_account_mappings. A global rule's set_vendor
// target is a contact id from the client it was written on
// (`source_contact_id`); this row says which of `tenant_id`'s own vendors
// stands in for it. Read by rule-symbol-resolution.service before its
// exact-name find-or-create.
export const tenantFirmContactMappings = pgTable('tenant_firm_contact_mappings', {
  id: uuid('id').primaryKey().defaultRandom(),
  firmId: uuid('firm_id').notNull().references(() => firms.id, { onDelete: 'cascade' }),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sourceContactId: uuid('source_contact_id').notNull().references(() => contacts.id, { onDelete: 'cascade' }),
  contactId: uuid('contact_id').notNull().references(() => contacts.id, { onDelete: 'cascade' }),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  uniqueMapping: uniqueIndex('idx_tfcm_firm_tenant_source').on(table.firmId, table.tenantId, table.sourceContactId),
  tenantIdx: index('idx_tfcm_tenant').on(table.tenantId),
}));
