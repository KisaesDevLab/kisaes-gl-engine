// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * A desktop request is as good as the sign-in behind it (lan-sessions-v1): the
 * access token's session chain must still have a live row, made from the
 * request's device (none for the host app, and none without LAN mode). Ending
 * a session (sign-out, a new password, eviction, removal) therefore ends its
 * access tokens at the next request.
 *
 * A token for acting as another person has no session of its own. It carries
 * the chain of the main Admin who asked for it (`acting_sid`) and is good
 * while that sign-in is live and that person is an active main Admin.
 */

import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { sessions, users } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';

export interface LiveSession {
  deviceId: string | null;
}

/** The main Admin behind an acting-as token: who, their session chain, and when the token ends (unix seconds). */
export interface ActingSession {
  adminId: string;
  chainId: string;
  expiresAt: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: string | undefined): v is string => v !== undefined && UUID_RE.test(v);

/** The user and, in the same lookup, their live session of this chain. */
export async function userWithSession(
  userId: string, sid: string | undefined,
): Promise<{ user: typeof users.$inferSelect | undefined; session: LiveSession | null }> {
  if (!isUuid(sid)) return { user: await db.query.users.findFirst({ where: eq(users.id, userId) }), session: null };
  const [row] = await db.select({ user: users, chainId: sessions.chainId, deviceId: sessions.deviceId })
    .from(users)
    .leftJoin(sessions, and(eq(sessions.userId, users.id), eq(sessions.chainId, sid), sql`${sessions.expiresAt} > NOW()`))
    .where(eq(users.id, userId))
    .limit(1);
  return { user: row?.user, session: row?.chainId ? { deviceId: row.deviceId } : null };
}

/** The live session of a main Admin who acts as another person; null when it ended or they are no main Admin now. */
export async function actingAdminSession(adminId: string | undefined, chainId: string | undefined): Promise<LiveSession | null> {
  if (!isUuid(adminId) || !isUuid(chainId)) return null;
  const [row] = await db.select({ deviceId: sessions.deviceId })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(
      eq(sessions.chainId, chainId), eq(sessions.userId, adminId), sql`${sessions.expiresAt} > NOW()`,
      eq(users.isActive, true), eq(users.isSuperAdmin, true),
    ))
    .limit(1);
  return row ?? null;
}

/** 401 SESSION_REVOKED without a live session, SESSION_DEVICE_MISMATCH for one from another device. */
export function assertLiveSession(session: LiveSession | null, device: string | undefined): void {
  if (!session) throw AppError.unauthorized('This sign-in has ended. Sign in again.', 'SESSION_REVOKED');
  if (session.deviceId !== (device ?? null)) {
    throw AppError.unauthorized('This sign-in belongs to another computer. Sign in again.', 'SESSION_DEVICE_MISMATCH');
  }
}
