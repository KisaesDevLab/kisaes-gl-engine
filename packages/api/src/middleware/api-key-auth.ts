// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { apiKeys, users, userTenantAccess } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { assertUserUsable } from './principal-check.js';
import { agentOrigin } from '../services/principal-context.js';
import { assertAgentCredentialLive, runAgentGate } from '../services/agent-gate.js';

function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export async function apiKeyAuth(req: Request, _res: Response, next: NextFunction) {
  const key = req.headers['x-api-key'] as string;
  if (!key) {
    throw AppError.unauthorized('Missing API key');
  }

  const keyHash = hashKey(key);
  const record = await db.query.apiKeys.findFirst({
    where: eq(apiKeys.keyHash, keyHash),
  });

  if (!record) {
    throw AppError.unauthorized('Invalid API key');
  }

  // Timing-safe comparison to prevent timing attacks
  try {
    if (!crypto.timingSafeEqual(Buffer.from(keyHash, 'hex'), Buffer.from(record.keyHash, 'hex'))) {
      throw AppError.unauthorized('Invalid API key');
    }
  } catch {
    throw AppError.unauthorized('Invalid API key');
  }

  const owner = await db.query.users.findFirst({ where: eq(users.id, record.userId) });

  // U-297 (agent-principal-v1): an agent user's key never replays the role
  // stored on the key. The role is read live from the agent's access row for
  // the key's company (falling back to users.role, as refresh() does), so a
  // role or template change in Team applies on the agent's next request.
  // U-299 (agent-allow-list-v1): a removed connection (key, user or access
  // off) is 403 MCP_OFF, and every agent request then passes the agent gate
  // (services/agent-gate.ts): company binding and the allow-list.
  let role = record.role;
  const isAgent = owner?.userType === 'agent';
  let agentCompanyId: string | null = null;
  if (isAgent) {
    const access = await db.query.userTenantAccess.findFirst({
      where: and(eq(userTenantAccess.userId, owner.id), eq(userTenantAccess.tenantId, record.tenantId)),
    });
    agentCompanyId = assertAgentCredentialLive({
      keyActive: record.isActive === true,
      keyExpired: !!record.expiresAt && new Date() > record.expiresAt,
      userActive: owner.isActive === true,
      accessActive: access?.isActive === true,
      boundCompanyId: record.allowedCompanies ?? null,
    });
    role = access!.role || owner.role;
    // A11 security review 2 (M6): an agent is never an owner. One given the role before this is checked as the
    // next role down (accountant: the same book rights, none of the owner-only powers); no data is migrated.
    if (role === 'owner') role = 'accountant';
  } else {
    if (!record.isActive) {
      throw AppError.unauthorized('API key has been revoked');
    }

    if (record.expiresAt && new Date() > record.expiresAt) {
      throw AppError.unauthorized('API key has expired');
    }

    // The key is only as alive as its owner: a deactivated (offboarded) user
    // must not keep API access through a key issued while they were active —
    // JWT auth enforces the same check on every request.
    // Security review S3: and while the owner must choose a new password (U-230), the key waits too.
    assertUserUsable(req, owner);
  }
  if (!owner) throw AppError.unauthorized('Account is deactivated');

  // Set request context
  req.userId = record.userId;
  req.tenantId = record.tenantId;
  req.userRole = role;
  req.principalKind = isAgent ? 'agent' : undefined;
  req.principalOrigin = isAgent ? agentOrigin(owner.id) : undefined;
  req.principalActionId = undefined;
  // Replay the OWNER's userType, never a blanket 'staff': a key minted
  // (historically) by an external client-type user must keep every
  // client gate (practice/TB/portal-staff routers 404 on 'client').
  // An agent stays 'staff' here; its kind is req.principalKind.
  req.userType = owner.userType === 'client' ? 'client' : 'staff';
  req.isSuperAdmin = false;
  req.impersonating = undefined;
  req.authKind = 'api_key';
  req.apiKeyId = record.id;

  if (isAgent) await runAgentGate(req, agentCompanyId!);

  // Update last used, at most once a minute per key (it was one write per
  // API call; the admin page shows it to the minute). Log failures instead
  // of silently swallowing them.
  const lastUsed = record.lastUsedAt ? new Date(record.lastUsedAt).getTime() : 0;
  if (Date.now() - lastUsed >= 60_000) {
    db.update(apiKeys).set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, record.id))
      .catch((err) => console.error(`Failed to update lastUsedAt for API key ${record.id}:`, err));
  }

  next();
}

/**
 * True when `key` is a live API key (exists, active, not expired). For
 * pre-auth gates (e.g. the larger invoice-email body limit) that must not
 * trust a header's mere presence; authenticate still runs in full after.
 */
export async function isLiveApiKey(key: string): Promise<boolean> {
  return isLive(await db.query.apiKeys.findFirst({ where: eq(apiKeys.keyHash, hashKey(key)) }));
}

/** The same for the key a download token was made with. */
export async function isLiveApiKeyId(id: string): Promise<boolean> {
  return isLive(await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, id) }));
}

function isLive(record: typeof apiKeys.$inferSelect | undefined): boolean {
  if (!record || !record.isActive) return false;
  return !(record.expiresAt && new Date() > record.expiresAt);
}
