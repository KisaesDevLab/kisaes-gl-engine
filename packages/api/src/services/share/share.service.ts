// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Screen share sessions — lifecycle, tickets, scope, limits, and audit. The
// WS gateway (share-gateway.ts) relays rrweb events; this module owns every
// session state transition and writes an audit row for each one.
//
// Live Help (services/live-help) creates every session and adds every viewer:
// the client asking is the consent, and only its own firm's admins and staff
// can join. The older code-and-approve flow (join codes, approve/deny,
// eject, extend) was removed on 2026-12-19.

import { randomBytes } from 'node:crypto';
import { and, count, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import {
  shareSessions,
  shareSessionParticipants,
  shareSessionAudit,
  users,
  tenants,
  userTenantAccess,
  systemSettings,
} from '../../db/schema/index.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { log } from '../../utils/logger.js';
import * as shareRedis from './share-redis.js';

export type ShareSession = typeof shareSessions.$inferSelect;
export type ShareParticipant = typeof shareSessionParticipants.$inferSelect;

const LIVE_STATUSES = ['pending', 'active'] as const;

// System-settings key for the runtime kill switch. Env SHARE_ENABLED is the
// boot-time master; this row lets an admin cut every live session without a
// restart (13.7). '1' = killed.
const KILL_SWITCH_KEY = 'share_kill_switch';

// ── Enablement resolution ───────────────────────────────────────────────────

export interface TenantShareSettings {
  enabled?: boolean | null; // null/absent → inherit global
  allowInboundCrossFirm?: boolean; // default true (global scope applies)
}

function tenantSettingsOf(row: { shareSettings?: unknown } | undefined | null): TenantShareSettings {
  const s = row?.shareSettings;
  return s && typeof s === 'object' ? (s as TenantShareSettings) : {};
}

export async function isKillSwitchOn(): Promise<boolean> {
  const row = await db.query.systemSettings.findFirst({ where: eq(systemSettings.key, KILL_SWITCH_KEY) });
  return row?.value === '1';
}

export async function setKillSwitch(on: boolean): Promise<void> {
  await db
    .insert(systemSettings)
    .values({ key: KILL_SWITCH_KEY, value: on ? '1' : '0', updatedAt: new Date() })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value: on ? '1' : '0', updatedAt: new Date() } });
  if (on) {
    // End every live session in the database first, so each one (and its
    // Live Help request) is recorded as ended by the kill switch rather than
    // by the sockets closing.
    const live = await db.select({ id: shareSessions.id }).from(shareSessions).where(inArray(shareSessions.status, [...LIVE_STATUSES]));
    for (const s of live) await endSession(s.id, 'kill_switch').catch(() => undefined);
    await shareRedis.publishControl({ type: 'kill-all', reason: 'kill_switch' });
  }
}

/**
 * Effective share enablement for a user acting in a tenant. Layered:
 * global env flag → runtime kill switch → tenant setting → per-user override
 * (D9, tri-state inheriting the tenant). Disabled surfaces 404, not 403
 * (2.8), so callers get a boolean and the route returns NotFound.
 */
export async function shareEnabledFor(userId: string, tenantId: string): Promise<boolean> {
  if (!env.SHARE_ENABLED) return false;
  if (await isKillSwitchOn()) return false;
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
  if (!tenant) return false;
  const ts = tenantSettingsOf(tenant);
  if (ts.enabled === false) return false;
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user || user.isActive === false) return false;
  if (user.shareAllowed === false) return false;
  return true;
}

// ── Audit ───────────────────────────────────────────────────────────────────

export async function audit(
  sessionId: string,
  event: string,
  opts: { participantId?: string | null; actorUserId?: string | null; detail?: Record<string, unknown> } = {},
): Promise<void> {
  try {
    await db.insert(shareSessionAudit).values({
      sessionId,
      participantId: opts.participantId ?? null,
      actorUserId: opts.actorUserId ?? null,
      event,
      detail: opts.detail ?? null,
    });
  } catch (err) {
    // Audit writes must never sink a lifecycle transition, but they must be
    // loud — audit is a load-bearing control here.
    log.error({
      component: 'share',
      event: 'audit_write_failed',
      sessionId,
      auditEvent: event,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── Session lifecycle ───────────────────────────────────────────────────────

export interface CreateSessionResult {
  sessionId: string;
  expiresAt: Date;
}

/** A share session, created by Live Help (help.service createRequest). */
export async function createSession(
  userId: string,
  tenantId: string,
  opts: { entityContext?: string | null; ip?: string | null; userAgent?: string | null },
): Promise<CreateSessionResult> {
  // Concurrent-session cap per tenant (13.5).
  const [liveCount] = await db
    .select({ n: count() })
    .from(shareSessions)
    .where(and(eq(shareSessions.tenantId, tenantId), inArray(shareSessions.status, [...LIVE_STATUSES])));
  if ((liveCount?.n ?? 0) >= env.SHARE_MAX_CONCURRENT_PER_TENANT) {
    throw AppError.badRequest('Too many active share sessions for this organization. Try again shortly.');
  }

  const expiresAt = new Date(Date.now() + env.SHARE_TTL_MINUTES * 60_000);
  const [row] = await db
    .insert(shareSessions)
    .values({
      tenantId,
      sharerUserId: userId,
      // The join-by-code flow is gone (2026-12-19). The column is required and
      // uniquely indexed on live sessions, so it holds a random value that no
      // code can ever match.
      joinCodeHash: randomBytes(32).toString('hex'),
      status: 'pending',
      entityContext: opts.entityContext ?? null,
      expiresAt,
      sharerIp: opts.ip ?? null,
      sharerUserAgent: opts.userAgent ?? null,
    })
    .returning();
  if (!row) throw new Error('insert returned no row');
  await audit(row.id, 'session_created', {
    actorUserId: userId,
    detail: { entityContext: row.entityContext, expiresAt: expiresAt.toISOString() },
  });
  await shareRedis.touchActivity(row.id);
  return { sessionId: row.id, expiresAt };
}

// ── Cross-firm + entity scope (Phase 4) ─────────────────────────────────────

/** A viewer is cross-firm when they hold no active tenancy in the sharer's
 *  tenant — neither their home tenant nor a user_tenant_access row. Computed
 *  server-side; never trusted from the client (4.5). */
export async function computeIsCrossFirm(viewerUserId: string, viewerHomeTenantId: string, sharerTenantId: string): Promise<boolean> {
  if (viewerHomeTenantId === sharerTenantId) return false;
  const access = await db.query.userTenantAccess.findFirst({
    where: and(
      eq(userTenantAccess.userId, viewerUserId),
      eq(userTenantAccess.tenantId, sharerTenantId),
      eq(userTenantAccess.isActive, true),
    ),
  });
  return !access;
}

/** SHARE_SCOPE enforcement (4.3). At `any` this is a pass-through, but the
 *  check exists so tightening is a config change, not a code change. */
export async function scopePermitsViewer(viewerUserId: string, viewerHomeTenantId: string, sharerTenantId: string): Promise<boolean> {
  if (env.SHARE_SCOPE === 'any') return true;
  if (viewerHomeTenantId === sharerTenantId) return true;
  if (env.SHARE_SCOPE === 'tenant') return false;
  // tenant_and_linked: an active tenancy in the sharer's tenant qualifies.
  const linked = await db.query.userTenantAccess.findFirst({
    where: and(
      eq(userTenantAccess.userId, viewerUserId),
      eq(userTenantAccess.tenantId, sharerTenantId),
      eq(userTenantAccess.isActive, true),
    ),
  });
  return !!linked;
}

/** A viewer ending their own view (3.12). */
export async function leaveSession(sessionId: string, viewerUserId: string): Promise<void> {
  const participant = await db.query.shareSessionParticipants.findFirst({
    where: and(
      eq(shareSessionParticipants.sessionId, sessionId),
      eq(shareSessionParticipants.viewerUserId, viewerUserId),
    ),
  });
  if (!participant) throw AppError.notFound('Participant not found');
  if (participant.status === 'approved' || participant.status === 'requested') {
    await db
      .update(shareSessionParticipants)
      .set({ status: 'left', endedAt: new Date() })
      .where(eq(shareSessionParticipants.id, participant.id));
    await audit(sessionId, 'participant_left', { participantId: participant.id, actorUserId: viewerUserId });
    await shareRedis.publishControl({ type: 'eject-participant', sessionId, participantId: participant.id });
    await shareRedis.publishControl({ type: 'participant-update', sessionId });
  }
}

/** A Live Help session (share_sessions.origin = 'help'). */
export async function isHelpSession(sessionId: string): Promise<boolean> {
  const [row] = await db.select({ origin: shareSessions.origin }).from(shareSessions).where(eq(shareSessions.id, sessionId)).limit(1);
  return row?.origin === 'help';
}

export async function endSession(
  sessionId: string,
  reason: string,
  actorUserId?: string | null,
): Promise<void> {
  const session = await db.query.shareSessions.findFirst({ where: eq(shareSessions.id, sessionId) });
  if (!session) throw AppError.notFound('Session not found');
  // Idempotent (3.12).
  if (!LIVE_STATUSES.includes(session.status as (typeof LIVE_STATUSES)[number])) return;

  const terminal = reason === 'expired' || reason === 'idle_timeout' ? 'expired' : reason === 'revoked' || reason === 'kill_switch' || reason === 'user_disabled' ? 'revoked' : 'ended';
  const bytes = await shareRedis.getBytes(sessionId);
  await db
    .update(shareSessions)
    .set({ status: terminal, endedAt: new Date(), endedReason: reason, bytesRelayed: bytes })
    .where(eq(shareSessions.id, sessionId));
  await db
    .update(shareSessionParticipants)
    .set({ status: 'left', endedAt: new Date() })
    .where(and(eq(shareSessionParticipants.sessionId, sessionId), inArray(shareSessionParticipants.status, ['approved', 'requested'])));
  await audit(sessionId, 'session_ended', { actorUserId: actorUserId ?? null, detail: { reason, bytesRelayed: bytes } });
  await shareRedis.publishControl({ type: 'end-session', sessionId, reason });
  // 13.10 — tickets expire on their own 30s TTL; purge everything else.
  await shareRedis.purgeSessionKeys(sessionId);
}

async function requireSharerSession(sessionId: string, actorUserId: string): Promise<ShareSession> {
  const session = await db.query.shareSessions.findFirst({ where: eq(shareSessions.id, sessionId) });
  if (!session) throw AppError.notFound('Session not found');
  // Enforced by user id, not role (4.9).
  if (session.sharerUserId !== actorUserId) throw AppError.forbidden('Only the sharer can do that.');
  return session;
}

// ── Tickets (Phase 5.3–5.4) ────────────────────────────────────────────────

export async function issueSharerTicket(sessionId: string, userId: string): Promise<string> {
  const session = await requireSharerSession(sessionId, userId);
  if (!LIVE_STATUSES.includes(session.status as (typeof LIVE_STATUSES)[number])) {
    throw AppError.badRequest('This session has ended.');
  }
  return shareRedis.issueTicket({ sessionId, userId, role: 'sharer', participantId: null });
}

export async function issueViewerTicket(participantId: string, userId: string): Promise<string> {
  const participant = await db.query.shareSessionParticipants.findFirst({
    where: eq(shareSessionParticipants.id, participantId),
  });
  if (!participant || participant.viewerUserId !== userId) throw AppError.notFound('Participant not found');
  // Ticket only after approval (5.4): requesting while `requested` is 409.
  if (participant.status === 'requested') throw AppError.conflict('Not yet approved.');
  if (participant.status !== 'approved') throw AppError.forbidden('You cannot join this session.');
  const session = await db.query.shareSessions.findFirst({ where: eq(shareSessions.id, participant.sessionId) });
  if (!session || !LIVE_STATUSES.includes(session.status as (typeof LIVE_STATUSES)[number])) {
    throw AppError.badRequest('This session has ended.');
  }
  return shareRedis.issueTicket({
    sessionId: participant.sessionId,
    userId,
    role: 'viewer',
    participantId,
  });
}

// ── Reads (3.13, 12.3, 12.4) ───────────────────────────────────────────────

export async function getSessionForUser(sessionId: string, userId: string): Promise<{
  session: Omit<ShareSession, 'joinCodeHash'>;
  participants: Array<ShareParticipant & { viewerName: string; viewerFirmName: string }>;
  role: 'sharer' | 'viewer' | 'admin';
} | null> {
  const session = await db.query.shareSessions.findFirst({ where: eq(shareSessions.id, sessionId) });
  if (!session) return null;
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  const participants = await db.query.shareSessionParticipants.findMany({
    where: eq(shareSessionParticipants.sessionId, sessionId),
    orderBy: [desc(shareSessionParticipants.requestedAt)],
  });
  const mine = participants.find((p) => p.viewerUserId === userId);
  // Only the sharer, a participant, or a tenant admin may read (4.9).
  const isSharer = session.sharerUserId === userId;
  const isAdmin = !!user && user.tenantId === session.tenantId && user.role === 'owner';
  if (!isSharer && !mine && !isAdmin) return null;

  const viewerIds = [...new Set(participants.map((p) => p.viewerUserId))];
  const viewerRows = viewerIds.length
    ? await db.query.users.findMany({ where: inArray(users.id, viewerIds) })
    : [];
  const tenantIds = [...new Set(participants.map((p) => p.viewerTenantId))];
  const tenantRows = tenantIds.length
    ? await db.query.tenants.findMany({ where: inArray(tenants.id, tenantIds) })
    : [];
  const nameOf = new Map(viewerRows.map((u) => [u.id, u.displayName ?? u.email]));
  const firmOf = new Map(tenantRows.map((t) => [t.id, t.name]));

  const { joinCodeHash: _hash, ...safeSession } = session;
  return {
    session: safeSession,
    participants: participants.map((p) => ({
      ...p,
      viewerName: nameOf.get(p.viewerUserId) ?? 'Unknown user',
      viewerFirmName: firmOf.get(p.viewerTenantId) ?? 'Unknown firm',
    })),
    role: isSharer ? 'sharer' : mine ? 'viewer' : 'admin',
  };
}

export interface AdminSessionRow {
  session: Omit<ShareSession, 'joinCodeHash'>;
  sharerName: string;
  participants: Array<{
    id: string;
    viewerName: string;
    viewerFirmName: string;
    status: string;
    isCrossFirm: boolean;
    scopeWarningShown: boolean;
    requestedAt: Date;
    approvedAt: Date | null;
    endedAt: Date | null;
  }>;
}

export async function listTenantSessions(
  tenantId: string,
  opts: { from?: Date; to?: Date; crossFirmOnly?: boolean; limit?: number; offset?: number } = {},
): Promise<AdminSessionRow[]> {
  const where = [eq(shareSessions.tenantId, tenantId)];
  if (opts.from) where.push(gt(shareSessions.createdAt, opts.from));
  if (opts.to) where.push(lt(shareSessions.createdAt, opts.to));
  const sessions = await db.query.shareSessions.findMany({
    where: and(...where),
    orderBy: [desc(shareSessions.createdAt)],
    limit: Math.min(opts.limit ?? 100, 500),
    offset: opts.offset ?? 0,
  });
  if (sessions.length === 0) return [];
  const sessionIds = sessions.map((s) => s.id);
  const participants = await db.query.shareSessionParticipants.findMany({
    where: inArray(shareSessionParticipants.sessionId, sessionIds),
  });
  const userIds = [...new Set([...sessions.map((s) => s.sharerUserId), ...participants.map((p) => p.viewerUserId)])];
  const userRows = userIds.length ? await db.query.users.findMany({ where: inArray(users.id, userIds) }) : [];
  const tenantIds = [...new Set(participants.map((p) => p.viewerTenantId))];
  const tenantRows = tenantIds.length ? await db.query.tenants.findMany({ where: inArray(tenants.id, tenantIds) }) : [];
  const nameOf = new Map(userRows.map((u) => [u.id, u.displayName ?? u.email]));
  const firmOf = new Map(tenantRows.map((t) => [t.id, t.name]));

  const rows = sessions.map((s) => {
    const { joinCodeHash: _h, ...safe } = s;
    const ps = participants
      .filter((p) => p.sessionId === s.id)
      .map((p) => ({
        id: p.id,
        viewerName: nameOf.get(p.viewerUserId) ?? 'Unknown user',
        viewerFirmName: firmOf.get(p.viewerTenantId) ?? 'Unknown firm',
        status: p.status,
        isCrossFirm: p.isCrossFirm,
        scopeWarningShown: !!p.scopeWarningShown,
        requestedAt: p.requestedAt,
        approvedAt: p.approvedAt,
        endedAt: p.endedAt,
      }));
    return { session: safe, sharerName: nameOf.get(s.sharerUserId) ?? 'Unknown user', participants: ps };
  });
  return opts.crossFirmOnly ? rows.filter((r) => r.participants.some((p) => p.isCrossFirm)) : rows;
}

// ── Admin controls (13.7–13.9) ─────────────────────────────────────────────

/** Firm admin terminates any live session in their tenant (13.8). */
export async function adminEndSession(sessionId: string, adminUserId: string, tenantId: string): Promise<void> {
  const session = await db.query.shareSessions.findFirst({ where: eq(shareSessions.id, sessionId) });
  if (!session || session.tenantId !== tenantId) throw AppError.notFound('Session not found');
  await endSession(sessionId, 'revoked', adminUserId);
}

/** Per-user disable (D9, 13.9): flips users.share_allowed and ends the
 *  user's live involvement — as sharer AND as viewer — immediately. */
export async function setUserShareAllowed(targetUserId: string, allowed: boolean | null, actorUserId: string): Promise<void> {
  await db.update(users).set({ shareAllowed: allowed }).where(eq(users.id, targetUserId));
  if (allowed === false) {
    const live = await db.query.shareSessions.findMany({
      where: and(eq(shareSessions.sharerUserId, targetUserId), inArray(shareSessions.status, [...LIVE_STATUSES])),
    });
    for (const s of live) await endSession(s.id, 'user_disabled', actorUserId);
    await shareRedis.publishControl({ type: 'end-user', userId: targetUserId, reason: 'user_disabled' });
    // Mark their live viewer rows ejected.
    const viewing = await db
      .select({ p: shareSessionParticipants })
      .from(shareSessionParticipants)
      .where(and(eq(shareSessionParticipants.viewerUserId, targetUserId), eq(shareSessionParticipants.status, 'approved')));
    for (const { p } of viewing) {
      await db
        .update(shareSessionParticipants)
        .set({ status: 'ejected', endedAt: new Date() })
        .where(eq(shareSessionParticipants.id, p.id));
      await audit(p.sessionId, 'participant_ejected', { participantId: p.id, actorUserId, detail: { reason: 'user_disabled' } });
      await shareRedis.publishControl({ type: 'eject-participant', sessionId: p.sessionId, participantId: p.id });
    }
  }
}

export async function setTenantShareSettings(tenantId: string, settings: TenantShareSettings): Promise<void> {
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
  if (!tenant) throw AppError.notFound('Tenant not found');
  const merged = { ...tenantSettingsOf(tenant), ...settings };
  await db.update(tenants).set({ shareSettings: merged, updatedAt: new Date() }).where(eq(tenants.id, tenantId));
  if (settings.enabled === false) {
    const live = await db.query.shareSessions.findMany({
      where: and(eq(shareSessions.tenantId, tenantId), inArray(shareSessions.status, [...LIVE_STATUSES])),
    });
    for (const s of live) await endSession(s.id, 'revoked', null);
  }
}

export async function getTenantShareSettings(tenantId: string): Promise<TenantShareSettings & { globalEnabled: boolean }> {
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
  return { ...tenantSettingsOf(tenant), globalEnabled: env.SHARE_ENABLED && !(await isKillSwitchOn()) };
}

// ── Sweeps (3.13, 12.8, 13.6) ──────────────────────────────────────────────

export async function sweepExpiredSessions(): Promise<number> {
  const live = await db.query.shareSessions.findMany({
    where: inArray(shareSessions.status, [...LIVE_STATUSES]),
  });
  let ended = 0;
  const idleMs = env.SHARE_IDLE_TIMEOUT_SECONDS * 1000;
  for (const s of live) {
    if (s.expiresAt.getTime() <= Date.now()) {
      await endSession(s.id, 'expired');
      ended += 1;
      continue;
    }
    // Idle timeout (13.6) — only bites once a viewer has ever been approved
    // (an unclaimed pending session is bounded by the TTL alone) and only
    // while the recorder should be flowing.
    if (s.status === 'active') {
      const last = await shareRedis.lastActivityAt(s.id);
      if (last !== null && Date.now() - last > idleMs) {
        await endSession(s.id, 'idle_timeout');
        ended += 1;
      }
    }
  }
  return ended;
}

/** Retention purge (12.8): audit rows past SHARE_AUDIT_RETENTION_DAYS, plus
 *  the session/participant rows they describe. Sets the session-local flag
 *  the append-only trigger honors. */
export async function purgeExpiredAudit(): Promise<number> {
  const cutoff = new Date(Date.now() - env.SHARE_AUDIT_RETENTION_DAYS * 24 * 3600_000);
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('mybooks.share_audit_retention', 'on', true)`);
    const oldSessions = await tx
      .select({ id: shareSessions.id })
      .from(shareSessions)
      .where(and(lt(shareSessions.createdAt, cutoff), inArray(shareSessions.status, ['ended', 'expired', 'revoked'])));
    if (oldSessions.length === 0) return 0;
    const ids = oldSessions.map((s) => s.id);
    // Audit rows cascade from sessions, but delete explicitly first so the
    // trigger flag is exercised deliberately rather than via cascade.
    await tx.delete(shareSessionAudit).where(inArray(shareSessionAudit.sessionId, ids));
    await tx.delete(shareSessionParticipants).where(inArray(shareSessionParticipants.sessionId, ids));
    await tx.delete(shareSessions).where(inArray(shareSessions.id, ids));
    return ids.length;
  });
  return result;
}

// Guard used by the byte-cap check in the gateway.
export async function enforceByteCap(sessionId: string, total: number): Promise<boolean> {
  if (total <= env.SHARE_MAX_BYTES_PER_SESSION) return false;
  await audit(sessionId, 'limit_breached', { detail: { limit: 'bytes', total } });
  await endSession(sessionId, 'byte_cap');
  return true;
}
