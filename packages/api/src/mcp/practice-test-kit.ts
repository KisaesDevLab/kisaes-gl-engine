// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Test helpers for the MCP Practice tools: clients with MCP, AI consent and
// feature flags on, staff with a role in each, keys and OAuth tokens, and
// calls through the real dispatcher. Imported by tests only.
//
// A test file also needs, at its top (vi.mock is per file):
//   vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));

import crypto from 'crypto';
import type { Request, Response } from 'express';
import { eq, sql } from 'drizzle-orm';
import type { PracticeFeatureFlagKey } from '@kis-books/shared';
import { db } from '../db/index.js';
import { aiConfig, apiKeys, companies, mcpConfig, oauthClients, oauthTokens, userTenantAccess, users } from '../db/schema/index.js';
import * as authService from '../services/auth.service.js';
import { setFlag } from '../services/feature-flags.service.js';
import { handleMcpRequest } from './server.js';

export interface TestClient {
  tenantId: string;
  companyId: string;
  ownerId: string;
  name: string;
}

export async function cleanMcpDb(): Promise<void> {
  await db.execute(sql`TRUNCATE
    audit_log, journal_lines, transactions, contacts, api_keys, mcp_request_log, mcp_confirmations, mcp_daily_counts,
    mcp_config, ai_config, oauth_tokens, oauth_authorization_codes, oauth_clients, tenant_feature_flags, user_permissions,
    accountant_company_exclusions, user_tenant_access, sessions, accounts, companies, users, tenants
    CASCADE`);
}

/** MCP on, AI on with its disclosure accepted. Call once, after cleanMcpDb. */
export async function setUpSystem(): Promise<void> {
  await db.insert(mcpConfig).values({ isEnabled: true, oauthEnabled: true });
  await db.insert(aiConfig).values({ isEnabled: true, adminDisclosureAcceptedAt: new Date(), disclosureVersion: 1 });
}

/** One client file with one company: MCP on, AI consent given, the flags on. */
export async function makeClient(name: string, flags: readonly PracticeFeatureFlagKey[]): Promise<TestClient> {
  const result = await authService.register({
    email: `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.com`,
    password: 'password123456', displayName: `${name} Owner`, companyName: `${name} Co`,
  });
  const tenantId = result.user.tenantId;
  const company = await db.query.companies.findFirst({ where: eq(companies.tenantId, tenantId) });
  await db.update(companies).set({ mcpEnabled: true, aiEnabled: true, aiDisclosureVersion: 1 }).where(eq(companies.id, company!.id));
  for (const flag of flags) await setFlag(tenantId, flag, { enabled: true });
  return { tenantId, companyId: company!.id, ownerId: result.user.id, name: `${name} Co` };
}

/** A second company in the same client file, set up like the first. */
export async function addCompany(client: TestClient, name: string): Promise<string> {
  const [row] = await db.insert(companies).values({
    tenantId: client.tenantId, businessName: name, mcpEnabled: true, aiEnabled: true, aiDisclosureVersion: 1,
  }).returning();
  return row!.id;
}

/** A staff user homed in `home`; give access to other clients with grant(). */
export async function makeStaff(home: TestClient, role = 'accountant', userType: 'staff' | 'client' = 'staff'): Promise<string> {
  const [row] = await db.insert(users).values({
    tenantId: home.tenantId, email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x', displayName: 'Staff Member', role, userType,
  }).returning();
  return row!.id;
}

export async function grant(userId: string, client: TestClient, role: string): Promise<void> {
  await db.insert(userTenantAccess).values({ userId, tenantId: client.tenantId, role, isActive: true });
}

const hash = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

export async function makeKey(userId: string, tenantId: string, scopes: string, allowedCompanies?: string): Promise<string> {
  const key = 'sk_live_' + crypto.randomBytes(32).toString('hex');
  await db.insert(apiKeys).values({
    tenantId, userId, name: 'test key', keyPrefix: key.slice(0, 12), keyHash: hash(key), role: 'accountant', scopes,
    ...(allowedCompanies ? { allowedCompanies } : {}),
  });
  return key;
}

/** An access token as a connected app holds it after sign-in. */
export async function makeOAuthToken(userId: string, scopes: string): Promise<string> {
  const token = `kis_at_${crypto.randomBytes(32).toString('hex')}`;
  const [client] = await db.insert(oauthClients).values({
    clientId: `kis_dyn_${crypto.randomUUID()}`, clientSecretHash: 'x', name: 'Claude', redirectUris: 'http://localhost/cb',
    tokenEndpointAuthMethod: 'none', isDynamic: true,
  }).returning();
  await db.insert(oauthTokens).values({
    clientId: client!.id, userId, accessTokenHash: hash(token), scopes, accessTokenExpiresAt: new Date(Date.now() + 3600_000),
  });
  return token;
}

interface RpcBody {
  result?: { isError?: boolean; content: Array<{ type: string; text: string }> };
  error?: { message: string };
}

/** One tools/call through handleMcpRequest. */
export async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<RpcBody> {
  let body: unknown;
  const req = {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, ip: '127.0.0.1',
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  };
  const res = {
    status() { return this; },
    json(b: unknown) { body = b; return this; },
    setHeader() { return this; },
    end() { return this; },
  };
  await handleMcpRequest(req as unknown as Request, res as unknown as Response);
  return body as RpcBody;
}

/** The result of a call that must have worked. */
export function data<T = Record<string, unknown>>(resp: RpcBody): T {
  if (resp.error || resp.result?.isError) throw new Error(`the call failed: ${failure(resp)}`);
  return JSON.parse(resp.result!.content[0]!.text) as T;
}

/** "CODE: message" of a call that failed; undefined when it worked. */
export function failure(resp: RpcBody): string | undefined {
  return resp.result?.isError ? resp.result.content[0]!.text : resp.error?.message;
}
