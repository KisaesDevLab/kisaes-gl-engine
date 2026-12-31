// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Test-only: a hand-made access token that desktop mode accepts, i.e. one with
 * a live session behind it (desktop/live-session.ts). For tests that add their
 * users by SQL instead of signing in. Imported by *.test.ts only.
 */

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

export interface TestTokenClaims {
  userId: string;
  tenantId: string;
  role: string;
  isSuperAdmin?: boolean;
}

/** Stores a session for the user and signs a 30-minute token of its chain. */
export async function desktopToken(claims: TestTokenClaims): Promise<string> {
  const { db } = await import('../db/index.js');
  const { sessions } = await import('../db/schema/index.js');
  const { env } = await import('../config/env.js');
  const chainId = crypto.randomUUID();
  await db.insert(sessions).values({
    userId: claims.userId, tenantId: claims.tenantId, role: claims.role, chainId,
    refreshTokenHash: crypto.randomUUID(), expiresAt: new Date(Date.now() + 3_600_000),
  });
  return jwt.sign({ ...claims, sid: chainId }, env.JWT_SECRET, { expiresIn: '30m' });
}

/** Ends every session of the users of these tenants, so a test can delete its users. */
export async function endTestSessions(tenantIds: string[]): Promise<void> {
  if (tenantIds.length === 0) return;
  const { db } = await import('../db/index.js');
  const { sessions, users } = await import('../db/schema/index.js');
  const { inArray } = await import('drizzle-orm');
  await db.delete(sessions).where(inArray(sessions.userId, db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tenantIds))));
}
