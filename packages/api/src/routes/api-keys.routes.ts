// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'crypto';
import { Router } from 'express';
import { eq, and, sql } from 'drizzle-orm';
import { authenticate, refuseActingAs, requireSessionAuth } from '../middleware/auth.js';
import { db } from '../db/index.js';
import { apiKeys } from '../db/schema/index.js';
import { auditLog } from '../middleware/audit.js';
import { assertSessionLiveInTx, lockUserForSession } from '../desktop/main-admin-account.js';
import { AppError } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { z } from 'zod';

export const apiKeysRouter = Router();
apiKeysRouter.use(authenticate);
// Keys are durable credentials: only an interactive staff session may mint
// or manage them. An API key must not be able to mint further keys, and
// external (client-type) users have no API surface — their portal access
// is cookie-based and permission-templated, and an sk_ key would replay
// as userType 'staff' (see api-key-auth.ts), bypassing every client gate.
apiKeysRouter.use(requireSessionAuth);
apiKeysRouter.use((req, _res, next) => {
  if (req.userType === 'client') throw AppError.notFound('Not found');
  next();
});

// U-297: an AI connection's key (owned by an agent user) is managed only
// through /mcp-connections; this router neither lists nor changes it.
const notAgentKey = sql`NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ${apiKeys.userId} AND u.user_type = 'agent')`;

function generateApiKey(): string {
  return 'sk_live_' + crypto.randomBytes(32).toString('hex');
}

function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

// List API keys (never returns full key)
apiKeysRouter.get('/', async (req, res) => {
  const keys = await db.select({
    id: apiKeys.id,
    name: apiKeys.name,
    keyPrefix: apiKeys.keyPrefix,
    role: apiKeys.role,
    isActive: apiKeys.isActive,
    lastUsedAt: apiKeys.lastUsedAt,
    expiresAt: apiKeys.expiresAt,
    createdAt: apiKeys.createdAt,
  }).from(apiKeys).where(and(eq(apiKeys.tenantId, req.tenantId), notAgentKey));

  res.json({ keys });
});

// What MCP scopes a role is permitted to mint. The previous
// implementation wrote no `scopes` column on insert, so the table default
// `all` applied and a readonly user could create an `sk_live_` key whose
// MCP session bypasses role-level write restrictions. Now the key's
// scopes are clamped to what the creating role is itself entitled to.
const SCOPES_FOR_ROLE: Record<string, string[]> = {
  owner: ['all'],
  accountant: ['read', 'write', 'reports', 'invoicing', 'banking', 'practice_read', 'practice'],
  // No Practice scopes: Practice refuses the read-only role.
  readonly: ['read', 'reports'],
};

/**
 * What a key of this role may be limited to. An owner's full set is the one
 * word 'all'; the owner may also choose any narrower scopes, which used to be
 * refused as "No valid scopes", so every owner key had full access.
 */
function choosableScopes(role: string): string[] {
  const full = SCOPES_FOR_ROLE[role] || ['read'];
  return full.includes('all') ? ['all', ...SCOPES_FOR_ROLE['accountant']!] : full;
}

// Generate new API key
apiKeysRouter.post('/', refuseActingAs, async (req, res) => {
  // Only the client's owner or a super admin makes a key. Before this any
  // staff session could mint one at its own level; the role and scope
  // clamps below still apply to the owner's own requests.
  if (!req.isSuperAdmin && req.userRole !== 'owner') {
    throw AppError.forbidden('Only the owner can create an API key. Ask the owner to create one for you.', 'API_KEY_OWNER_ONLY');
  }
  const { name, role, expiresAt, scopes } = req.body;
  if (!name) {
    res.status(400).json({ error: { message: 'Name is required' } });
    return;
  }

  // Role authorization — cannot create keys with higher privileges than your own.
  // The key's role is replayed verbatim as req.userRole on every request
  // (api-key-auth.ts), so this clamp IS the privilege boundary: a readonly
  // or template-restricted bookkeeper minting an 'accountant' key would
  // otherwise get full accountant permissions through the REST/MCP surface.
  const validRoles = ['owner', 'accountant', 'readonly'];
  const requestedRole = role || (validRoles.includes(req.userRole) ? req.userRole : 'readonly');
  if (!validRoles.includes(requestedRole)) {
    res.status(400).json({ error: { message: `Invalid role. Must be one of: ${validRoles.join(', ')}` } });
    return;
  }
  const ROLE_RANK: Record<string, number> = { readonly: 1, bookkeeper: 1, accountant: 2, owner: 3 };
  const callerRank = req.isSuperAdmin ? 3 : (ROLE_RANK[req.userRole] ?? 0);
  const requestedRank = ROLE_RANK[requestedRole] ?? 99;
  if (requestedRank > callerRank) {
    res.status(403).json({ error: { message: 'Cannot create an API key with more privileges than your own role', code: 'API_KEY_ROLE_ESCALATION' } });
    return;
  }

  // Clamp requested scopes to what the role allows. If the caller didn't
  // specify scopes, default to the role's full envelope (which is still
  // narrower than the previous `all` default for non-owners).
  const allowedForRole = SCOPES_FOR_ROLE[requestedRole] || ['read'];
  const requestedScopes: string[] = Array.isArray(scopes)
    ? scopes
    : typeof scopes === 'string' && scopes.length > 0
      ? scopes.split(',').map((s) => s.trim()).filter(Boolean)
      : allowedForRole;
  const choosable = choosableScopes(requestedRole);
  const scopesToStore = requestedScopes.filter((s) => choosable.includes(s));
  if (scopesToStore.length === 0) {
    res.status(400).json({ error: { message: `No valid scopes for role ${requestedRole}` } });
    return;
  }

  const rawKey = generateApiKey();
  const keyHash = hashKey(rawKey);
  const keyPrefix = rawKey.slice(0, 12);

  const [record] = await db.transaction(async (tx) => {
    // Desktop: in turn with whatever ends the caller's sign-ins and keys.
    await lockUserForSession(tx, req.userId);
    await assertSessionLiveInTx(tx, req.userId, req.sessionChainId);
    return tx.insert(apiKeys).values({
      tenantId: req.tenantId,
      userId: req.userId,
      name,
      keyPrefix,
      keyHash,
      role: requestedRole,
      scopes: scopesToStore.join(','),
      expiresAt: expiresAt ? new Date(expiresAt) : null,
    }).returning();
  });

  // Audit only the metadata — never log keyHash/rawKey.
  if (record) {
    await auditLog(req.tenantId, 'create', 'api_key', record.id, null,
      { name: record.name, role: record.role, keyPrefix, scopes: scopesToStore }, req.userId);
  }

  // Return the full key ONCE — it cannot be retrieved again
  res.status(201).json({
    key: {
      id: record!.id,
      name: record!.name,
      keyPrefix,
      role: record!.role,
      createdAt: record!.createdAt,
      expiresAt: record!.expiresAt,
    },
    apiKey: rawKey, // Only returned on creation
  });
});

// Who may rename or revoke a key: the client's owner, a super admin, or the
// person who created the key. Before this any staff session, read-only
// included, could rename or revoke every key of the client.
function assertMayManageKey(
  req: { userRole: string; isSuperAdmin?: boolean; userId: string },
  key: { userId: string | null },
): void {
  if (req.isSuperAdmin || req.userRole === 'owner' || key.userId === req.userId) return;
  throw AppError.forbidden(
    'Only the owner or the person who created this API key can change or revoke it.',
    'API_KEY_NOT_YOURS',
  );
}

// `isActive: false` revokes (same as DELETE). `true` is refused below: a
// revoked key is never switched back on; a new key must be made instead.
const updateApiKeySchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  isActive: z.boolean().optional(),
});

// Update API key (rename, or revoke with isActive: false)
apiKeysRouter.put('/:id', refuseActingAs, validate(updateApiKeySchema), async (req, res) => {
  const { name, isActive } = req.body as z.infer<typeof updateApiKeySchema>;
  const before = await db.query.apiKeys.findFirst({
    where: and(eq(apiKeys.id, req.params['id']!), eq(apiKeys.tenantId, req.tenantId), notAgentKey),
  });
  if (!before) {
    res.status(404).json({ error: { message: 'API key not found' } });
    return;
  }
  assertMayManageKey(req, before);
  if (isActive === true && !before.isActive) {
    throw AppError.badRequest('A revoked API key cannot be turned back on. Create a new key instead.', 'API_KEY_REVOKED');
  }
  const [updated] = await db.update(apiKeys)
    .set({
      ...(name !== undefined ? { name } : {}),
      ...(isActive === false ? { isActive: false } : {}),
    })
    .where(and(eq(apiKeys.id, req.params['id']!), eq(apiKeys.tenantId, req.tenantId), notAgentKey))
    .returning();

  if (!updated) {
    res.status(404).json({ error: { message: 'API key not found' } });
    return;
  }
  await auditLog(req.tenantId, 'update', 'api_key', updated.id,
    { name: before.name, isActive: before.isActive },
    { name: updated.name, isActive: updated.isActive }, req.userId);
  res.json({ key: { id: updated.id, name: updated.name, isActive: updated.isActive } });
});

// Revoke API key
apiKeysRouter.delete('/:id', refuseActingAs, async (req, res) => {
  const before = await db.query.apiKeys.findFirst({
    where: and(eq(apiKeys.id, req.params['id']!), eq(apiKeys.tenantId, req.tenantId), notAgentKey),
  });
  // Unknown key: answered as before (nothing to revoke, nothing changed).
  if (before) {
    assertMayManageKey(req, before);
    await db.update(apiKeys)
      .set({ isActive: false })
      .where(and(eq(apiKeys.id, req.params['id']!), eq(apiKeys.tenantId, req.tenantId), notAgentKey));
    await auditLog(req.tenantId, 'update', 'api_key', req.params['id']!,
      { name: before.name, isActive: before.isActive },
      { name: before.name, isActive: false, action: 'revoke' }, req.userId);
  }
  res.json({ message: 'API key revoked' });
});
