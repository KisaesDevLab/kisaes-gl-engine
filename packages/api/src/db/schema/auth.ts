// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import {
  bigint, pgTable, smallint, uuid, varchar, boolean, integer, timestamp, uniqueIndex, jsonb, text } from 'drizzle-orm/pg-core';

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 255 }).notNull(),
  slug: varchar('slug', { length: 100 }).unique().notNull(),
  reportSettings: jsonb('report_settings'),
  // Added in VIBE_MYBOOKS_PRACTICE_BUILD_PLAN Phase 2a. Stores
  // per-tenant overrides for the 4-bucket classification
  // thresholds; shape is a partial ClassificationThresholds
  // (merged with defaults from shared/constants).
  practiceSettings: jsonb('practice_settings'),
  // Peer screen share (addendum): { enabled?: boolean|null,
  // allowInboundCrossFirm?: boolean }. `enabled` null/absent inherits the
  // global SHARE_ENABLED flag.
  shareSettings: jsonb('share_settings'),
  // Desktop mode only (migration 0216): the one hidden workspace tenant that
  // holds every user row and no company. Partial unique index
  // uniq_tenants_workspace allows at most one. Always false on the server.
  isWorkspace: boolean('is_workspace').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  email: varchar('email', { length: 255 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  displayName: varchar('display_name', { length: 255 }),
  role: varchar('role', { length: 50 }).notNull().default('owner'),
  // `user_type` is orthogonal to `role` — every firm staffer uses
  // a staff role (owner/accountant/bookkeeper/readonly) and is a
  // 'staff' user_type. 'client' is an external, non-staff user
  // invited from a tenant's Team page whose access is tailored via
  // permission templates/overrides — a supported feature, not gated
  // behind a commercial license. Portal contacts are not users and
  // live elsewhere.
  // 'agent' (U-297, migration 0292) is a no-login principal the engine
  // mints for an MCP connection: it owns one API key, never a session or
  // password, and its role is read live on every request (api-key-auth.ts).
  userType: varchar('user_type', { length: 20 }).notNull().default('staff'),
  isActive: boolean('is_active').default(true),
  isSuperAdmin: boolean('is_super_admin').default(false),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  displayPreferences: jsonb('display_preferences').default('{"fontScale":1,"theme":"system"}'),
  // 2FA fields
  tfaEnabled: boolean('tfa_enabled').default(false),
  tfaMethods: text('tfa_methods').default(''), // comma-separated: email,sms,totp
  tfaPreferredMethod: varchar('tfa_preferred_method', { length: 20 }),
  tfaPhone: varchar('tfa_phone', { length: 30 }),
  tfaPhoneVerified: boolean('tfa_phone_verified').default(false),
  tfaTotpSecretEncrypted: text('tfa_totp_secret_encrypted'),
  tfaTotpVerified: boolean('tfa_totp_verified').default(false),
  // Last accepted TOTP time-step (migration 0158) — replay guard.
  tfaTotpLastStep: bigint('tfa_totp_last_step', { mode: 'number' }),
  tfaRecoveryCodesEncrypted: text('tfa_recovery_codes_encrypted'),
  tfaRecoveryCodesRemaining: integer('tfa_recovery_codes_remaining').default(0),
  tfaFailedAttempts: integer('tfa_failed_attempts').default(0),
  tfaLockedUntil: timestamp('tfa_locked_until', { withTimezone: true }),
  // Login lockout
  loginFailedAttempts: integer('login_failed_attempts').default(0),
  loginLockedUntil: timestamp('login_locked_until', { withTimezone: true }),
  // Passwordless fields
  preferredLoginMethod: varchar('preferred_login_method', { length: 20 }).default('password'), // password | magic_link | passkey
  magicLinkEnabled: boolean('magic_link_enabled').default(false),
  // Peer screen share per-user override (D9). Tri-state: null inherits the
  // tenant setting; false blocks this user from sharing AND viewing.
  shareAllowed: boolean('share_allowed'),
  // Desktop recovery key (U-23, migration 0279): SHA-256 hex of the
  // normalised key, never the key. Null = no key.
  recoveryKeyHash: varchar('recovery_key_hash', { length: 64 }),
  // Must choose a new password before anything else (U-230, desktop only).
  passwordChangeRequired: boolean('password_change_required').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  tenantEmailIdx: uniqueIndex('users_tenant_email_idx').on(table.tenantId, table.email),
}));

// Desktop: the install's link to a firm for resetting the main Admin's lost
// password, and the open request (portal-reset-v1, migration 0317). One row
// at most. The request code itself is never stored (desktop/portal-reset-request.ts).
export const desktopPortalReset = pgTable('desktop_portal_reset', {
  id: smallint('id').primaryKey().default(1),
  userId: uuid('user_id').notNull(),
  firmId: varchar('firm_id', { length: 31 }).notNull(),
  firmName: varchar('firm_name', { length: 200 }).notNull(),
  linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
  requestHash: varchar('request_hash', { length: 64 }),
  requestExpiresAt: timestamp('request_expires_at', { withTimezone: true }),
});

export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  tokenHash: varchar('token_hash', { length: 255 }).notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  refreshTokenHash: varchar('refresh_token_hash', { length: 255 }).notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  // The tenant/role this session is operating under, so token refresh
  // preserves a mid-session tenant switch instead of reverting to the
  // user's home tenant. Nullable: pre-migration sessions fall back to the
  // user's home tenant/role at refresh time.
  tenantId: uuid('tenant_id'),
  role: varchar('role', { length: 20 }),
  // Original authentication instant for this session chain (migration
  // 0157); carried through refresh rotation → JWT auth_time.
  authTime: timestamp('auth_time', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  // Session chain (migration 0285, U-290): one id from sign-in through every
  // refresh rotation; access tokens carry it as `sid`.
  chainId: uuid('chain_id').notNull().defaultRandom(),
  // LAN device fingerprint the chain was created from (NULL: host app, server).
  deviceId: varchar('device_id', { length: 64 }),
  // Fingerprint of the JWT_SECRET the session was issued under (migration
  // 0304, session-secret-generation-v1); a refresh under another secret is
  // refused. NULL: issued before 0304, refreshes and is stamped on rotation.
  secretFp: varchar('secret_fp', { length: 64 }),
});
