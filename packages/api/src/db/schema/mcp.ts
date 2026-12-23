// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { pgTable, uuid, varchar, char, date, text, boolean, integer, bigint, timestamp, index, uniqueIndex, jsonb } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { companies } from './company.js';
import { tenants, users } from './auth.js';

// OAuth Clients (registered by super admin)
export const oauthClients = pgTable('oauth_clients', {
  id: uuid('id').primaryKey().defaultRandom(),
  clientId: varchar('client_id', { length: 100 }).notNull().unique(),
  clientSecretHash: varchar('client_secret_hash', { length: 255 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  redirectUris: text('redirect_uris').notNull(), // comma-separated
  grantTypes: text('grant_types').default('authorization_code'),
  scopes: text('scopes').default('all'),
  isActive: boolean('is_active').default(true),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  // 'none' = a public client (PKCE, no secret): an MCP connector that
  // registered itself. 'client_secret_post' = a client an admin created.
  tokenEndpointAuthMethod: varchar('token_endpoint_auth_method', { length: 40 }).notNull().default('client_secret_post'),
  // Registered itself through POST /oauth/register (RFC 7591).
  isDynamic: boolean('is_dynamic').notNull().default(false),
});

// OAuth Tokens
export const oauthTokens = pgTable('oauth_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  clientId: uuid('client_id').notNull(),
  userId: uuid('user_id').notNull(),
  accessTokenHash: varchar('access_token_hash', { length: 255 }).notNull().unique(),
  refreshTokenHash: varchar('refresh_token_hash', { length: 255 }).unique(),
  scopes: text('scopes').notNull(),
  accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }).notNull(),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  // The resource (RFC 8707) the token was issued for: this install's /mcp URL.
  resource: text('resource'),
}, (table) => ({
  accessIdx: index('idx_ot_access').on(table.accessTokenHash),
  userIdx: index('idx_ot_user').on(table.userId),
}));

// OAuth Authorization Codes
export const oauthAuthorizationCodes = pgTable('oauth_authorization_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  clientId: uuid('client_id').notNull(),
  userId: uuid('user_id').notNull(),
  codeHash: varchar('code_hash', { length: 255 }).notNull().unique(),
  redirectUri: text('redirect_uri').notNull(),
  scopes: text('scopes').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  used: boolean('used').default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  // PKCE (RFC 7636): the S256 challenge the token request must answer.
  codeChallenge: varchar('code_challenge', { length: 128 }),
  codeChallengeMethod: varchar('code_challenge_method', { length: 10 }),
  resource: text('resource'),
});

// MCP Request Log
export const mcpRequestLog = pgTable('mcp_request_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  authMethod: varchar('auth_method', { length: 20 }).notNull(), // api_key | oauth
  apiKeyId: uuid('api_key_id'),
  oauthClientId: uuid('oauth_client_id'),
  toolName: varchar('tool_name', { length: 100 }),
  resourceUri: varchar('resource_uri', { length: 500 }),
  companyId: uuid('company_id'),
  parameters: jsonb('parameters'),
  status: varchar('status', { length: 20 }), // success | error | rate_limited
  errorCode: varchar('error_code', { length: 50 }),
  responseSummary: text('response_summary'),
  ipAddress: varchar('ip_address', { length: 45 }),
  userAgent: text('user_agent'),
  durationMs: integer('duration_ms'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  userIdx: index('idx_mrl_user').on(table.userId, table.createdAt),
  keyIdx: index('idx_mrl_key').on(table.apiKeyId, table.createdAt),
  companyIdx: index('idx_mrl_company').on(table.companyId, table.createdAt),
}));

// The one-time code between a two-step tool's preview and its confirmed call
// (migration 0316, mcp/confirm.ts). company_id is NULL for a tool that runs
// in no client. Install-local, 10 minutes, used once.
export const mcpConfirmations = pgTable('mcp_confirmations', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Hex SHA-256 of the code; the code itself is never stored. */
  codeHash: char('code_hash', { length: 64 }).notNull().unique(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'cascade' }),
  /** The API key, or the person's sign-in to one connected app (mcp/context.ts principalOf). */
  principal: varchar('principal', { length: 120 }).notNull(),
  toolName: varchar('tool_name', { length: 100 }).notNull(),
  argsHash: char('args_hash', { length: 64 }).notNull(),
  stateHash: char('state_hash', { length: 64 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
}, (table) => ({
  expiresIdx: index('idx_mcp_confirmations_expires').on(table.expiresAt),
}));

// Capped things a person did on a UTC day (migration 0316, mcp/daily-cap.ts).
export const mcpDailyCounts = pgTable('mcp_daily_counts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'cascade' }),
  purpose: varchar('purpose', { length: 40 }).notNull(),
  day: date('day').notNull(),
  count: integer('count').notNull().default(0),
}, (table) => ({
  uniq: uniqueIndex('uq_mcp_daily_counts').on(
    table.userId, table.purpose, table.day, sql`COALESCE(${table.companyId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
  ),
}));

// MCP System Configuration (singleton)
export const mcpConfig = pgTable('mcp_config', {
  id: uuid('id').primaryKey().defaultRandom(),
  isEnabled: boolean('is_enabled').default(false),
  maxKeysPerUser: integer('max_keys_per_user').default(5),
  systemRateLimitPerMinute: integer('system_rate_limit_per_minute').default(500),
  allowedScopes: text('allowed_scopes').default('all,read,write,reports,banking,invoicing'),
  oauthEnabled: boolean('oauth_enabled').default(false),
  requireKeyExpiration: boolean('require_key_expiration').default(false),
  maxKeyLifetimeDays: integer('max_key_lifetime_days'),
  configuredBy: uuid('configured_by'),
  configuredAt: timestamp('configured_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});
