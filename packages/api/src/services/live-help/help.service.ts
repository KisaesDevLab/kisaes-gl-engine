// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Live Help (Build Plans/LIVE_HELP_PLAN.md, owner Q&A 2026-12-18).
//
// A user of a client company asks the company's firm for help during the
// firm's help hours. Any firm admin or staff member may join from Firm ->
// Help; asking is the client's consent, so no per-viewer Approve runs (the
// participant row records approved_via = 'help_request'). The joined staff
// member may add one colleague. Nobody joins in 10 minutes: the request
// expires and the client may leave a callback note.
//
// A request owns one share session (share_sessions.origin = 'help'); the
// screen-share engine does the capture, relay, masking, idle timeout, kill
// switch and audit. help_requests is the queue and the Firm -> Help log.

import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, sql, count } from 'drizzle-orm';
import {
  LIVE_HELP_EXPIRE_MINUTES,
  LIVE_HELP_LOG_DAYS,
  LIVE_HELP_REALERT_MINUTES,
  isLiveHelpOpen,
  type CreateHelpRequestInput,
  type HelpLogQuery,
  type HelpRequestStatus,
} from '@kis-books/shared';
import { db } from '../../db/index.js';
import {
  firmUsers,
  firms,
  helpRequests,
  shareSessionParticipants,
  shareSessions,
  tenants,
  users,
  userTenantAccess,
} from '../../db/schema/index.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { auditLog } from '../../middleware/audit.js';
import * as shareService from '../share/share.service.js';
import * as shareRedis from '../share/share-redis.js';
import * as tenantFirmAssignment from '../tenant-firm-assignment.service.js';
import { getSettings } from './settings.service.js';

const OPEN: HelpRequestStatus[] = ['waiting', 'active'];
const MINUTE = 60_000;

type HelpRow = typeof helpRequests.$inferSelect;

// ── Availability ───────────────────────────────────────────────────────────

/** The server allows Help at all: the share switch is on, the kill switch
 *  off, and the viewing scope admits a firm's staff. */
export async function serverAllowsHelp(): Promise<boolean> {
  if (!env.SHARE_ENABLED) return false;
  if (env.SHARE_SCOPE === 'tenant') return false;
  return !(await shareService.isKillSwitchOn());
}

/** This user of this company may ask: the server allows Help, and neither
 *  the company nor the user was opted out of screen sharing (the company
 *  owner's Settings -> Screen Sharing switches). */
async function userMayAsk(userId: string, tenantId: string): Promise<boolean> {
  if (!(await serverAllowsHelp())) return false;
  return shareService.shareEnabledFor(userId, tenantId);
}

/** An active firm admin or staff member of this firm (not read-only, and a
 *  super admin's path access alone is not membership). */
async function isFirmHelper(firmId: string, userId: string): Promise<boolean> {
  const [row] = await db.select({ role: firmUsers.firmRole }).from(firmUsers)
    .where(and(eq(firmUsers.firmId, firmId), eq(firmUsers.userId, userId), eq(firmUsers.isActive, true))).limit(1);
  return row?.role === 'firm_admin' || row?.role === 'firm_staff';
}

async function isFirmMember(firmId: string, userId: string): Promise<boolean> {
  const [row] = await db.select({ id: firmUsers.id }).from(firmUsers)
    .where(and(eq(firmUsers.firmId, firmId), eq(firmUsers.userId, userId), eq(firmUsers.isActive, true))).limit(1);
  return !!row;
}

export interface ClientHelpState {
  /** Show Get help: Help on, inside hours, this user may ask. */
  available: boolean;
  firmName: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  /** This user's latest request from the last day, if any. */
  request: ClientRequestView | null;
}

export interface ClientRequestView {
  id: string;
  status: HelpRequestStatus;
  shareSessionId: string | null;
  createdAt: string;
  helperName: string | null;
  colleagueName: string | null;
  callbackSent: boolean;
  expiresAt: string;
}

/** A staff member's name as the client sees it: never their email. */
async function nameOf(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [u] = await db.select({ displayName: users.displayName }).from(users).where(eq(users.id, userId)).limit(1);
  return u ? (u.displayName?.trim() || 'Firm staff') : null;
}

async function clientView(row: HelpRow): Promise<ClientRequestView> {
  return {
    id: row.id,
    status: row.status as HelpRequestStatus,
    shareSessionId: OPEN.includes(row.status as HelpRequestStatus) ? row.shareSessionId : null,
    createdAt: row.createdAt.toISOString(),
    helperName: await nameOf(row.answeredByUserId),
    colleagueName: await nameOf(row.colleagueUserId),
    callbackSent: !!row.callbackAt,
    expiresAt: new Date(row.createdAt.getTime() + LIVE_HELP_EXPIRE_MINUTES * MINUTE).toISOString(),
  };
}

/** The firm that answers a client company, and why it may not. */
async function answeringFirm(userId: string, tenantId: string): Promise<{ firmId: string; firmName: string } | null> {
  const assignment = await tenantFirmAssignment.getActiveForTenant(tenantId);
  if (!assignment) return null;
  const [firm] = await db.select({ name: firms.name, isActive: firms.isActive }).from(firms).where(eq(firms.id, assignment.firmId)).limit(1);
  if (!firm?.isActive) return null;
  // The firm's own staff are the helpers, never the asker.
  if (await isFirmMember(assignment.firmId, userId)) return null;
  return { firmId: assignment.firmId, firmName: firm.name };
}

export async function clientState(userId: string, tenantId: string, now: Date = new Date()): Promise<ClientHelpState> {
  const empty: ClientHelpState = { available: false, firmName: null, contactPhone: null, contactEmail: null, request: null };
  if (!(await userMayAsk(userId, tenantId))) return empty;
  const firm = await answeringFirm(userId, tenantId);
  if (!firm) return empty;
  const { settings } = await getSettings(firm.firmId);
  const since = new Date(now.getTime() - 24 * 60 * MINUTE);
  const [latest] = await db.select().from(helpRequests)
    .where(and(eq(helpRequests.requesterUserId, userId), eq(helpRequests.tenantId, tenantId), gte(helpRequests.createdAt, since)))
    .orderBy(desc(helpRequests.createdAt)).limit(1);
  return {
    available: isLiveHelpOpen(settings, now),
    firmName: firm.firmName,
    contactPhone: settings.contactPhone,
    contactEmail: settings.contactEmail,
    request: latest ? await clientView(latest) : null,
  };
}

// ── Client actions ─────────────────────────────────────────────────────────

export async function createRequest(
  userId: string,
  tenantId: string,
  input: CreateHelpRequestInput,
  meta: { ip?: string | null; userAgent?: string | null },
): Promise<ClientRequestView> {
  if (!(await userMayAsk(userId, tenantId))) throw AppError.notFound('Not found');
  const firm = await answeringFirm(userId, tenantId);
  if (!firm) throw AppError.forbidden('Help is not available for this company.', 'HELP_UNAVAILABLE');
  const { settings } = await getSettings(firm.firmId);
  if (!isLiveHelpOpen(settings, new Date())) throw AppError.badRequest('Help is closed right now.', 'HELP_CLOSED');

  const [open] = await db.select({ id: helpRequests.id }).from(helpRequests)
    .where(and(eq(helpRequests.requesterUserId, userId), inArray(helpRequests.status, OPEN))).limit(1);
  if (open) throw AppError.conflict('You already have a help request open.', 'HELP_ALREADY_OPEN');

  const session = await shareService.createSession(userId, tenantId, { ip: meta.ip ?? null, userAgent: meta.userAgent ?? null });
  await db.update(shareSessions).set({ origin: 'help' }).where(eq(shareSessions.id, session.sessionId));
  let row: HelpRow | undefined;
  try {
    [row] = await db.insert(helpRequests).values({
      firmId: firm.firmId,
      tenantId,
      requesterUserId: userId,
      status: 'waiting',
      shareSessionId: session.sessionId,
      pagePath: input.pagePath ?? null,
    }).returning();
  } catch (err) {
    // Two clicks at once: the one-open-request index keeps the first.
    await shareService.endSession(session.sessionId, 'help_duplicate', userId);
    if (err instanceof Error && err.message.includes('help_requests_one_open_idx')) {
      throw AppError.conflict('You already have a help request open.', 'HELP_ALREADY_OPEN');
    }
    throw err;
  }
  if (!row) throw AppError.internal('Could not create the help request');
  await shareService.audit(session.sessionId, 'help_requested', { actorUserId: userId, detail: { helpRequestId: row.id, firmId: firm.firmId } });
  await auditLog(tenantId, 'create', 'help_request', row.id, null, { firmId: firm.firmId, pagePath: row.pagePath }, userId);
  return clientView(row);
}

async function requireOwnRequest(userId: string, requestId: string): Promise<HelpRow> {
  const [row] = await db.select().from(helpRequests).where(eq(helpRequests.id, requestId)).limit(1);
  if (!row || row.requesterUserId !== userId) throw AppError.notFound('Help request not found');
  return row;
}

/** End the request and its share session, only if it is still in the status
 *  the caller saw: a sweep that read 'waiting' must not expire a request a
 *  staff member has just joined (the row lock makes the UPDATE re-check). */
async function finish(
  row: HelpRow,
  from: 'waiting' | 'active',
  status: 'ended' | 'cancelled' | 'expired',
  reason: string,
  actorUserId: string | null,
): Promise<boolean> {
  const updated = await db.update(helpRequests)
    .set({ status, endedAt: new Date(), endReason: reason })
    .where(and(eq(helpRequests.id, row.id), eq(helpRequests.status, from)))
    .returning({ id: helpRequests.id });
  if (updated.length === 0) return false;
  await auditLog(row.tenantId, 'update', 'help_request', row.id, { status: from }, { status, reason }, actorUserId ?? undefined);
  if (row.shareSessionId) {
    await shareService.audit(row.shareSessionId, `help_${status}`, { actorUserId, detail: { helpRequestId: row.id, reason } });
    await shareService.endSession(row.shareSessionId, reason, actorUserId).catch(() => undefined);
  }
  return true;
}

/** The client stops: cancel while waiting, end while active. */
export async function clientStop(userId: string, requestId: string): Promise<{ status: HelpRequestStatus }> {
  const row = await requireOwnRequest(userId, requestId);
  if (row.status === 'waiting' && (await finish(row, 'waiting', 'cancelled', 'cancelled_by_client', userId))) {
    return { status: 'cancelled' };
  }
  // Waiting a moment ago, joined since: stop it as an active session.
  const current = row.status === 'waiting' ? await requireOwnRequest(userId, requestId) : row;
  if (current.status === 'active' && (await finish(current, 'active', 'ended', 'ended_by_client', userId))) {
    return { status: 'ended' };
  }
  const [after] = await db.select({ status: helpRequests.status }).from(helpRequests).where(eq(helpRequests.id, row.id)).limit(1);
  return { status: (after?.status ?? row.status) as HelpRequestStatus };
}

/** The client's socket ticket: the client is the sharer of the help session. */
export async function clientTicket(userId: string, requestId: string): Promise<string> {
  const row = await requireOwnRequest(userId, requestId);
  if (!OPEN.includes(row.status as HelpRequestStatus) || !row.shareSessionId) throw AppError.badRequest('This help request has ended.');
  return shareService.issueSharerTicket(row.shareSessionId, userId);
}

/** After expiry, the client leaves a note for a callback. */
export async function leaveCallback(userId: string, requestId: string, note: string): Promise<ClientRequestView> {
  const row = await requireOwnRequest(userId, requestId);
  if (row.status !== 'expired') throw AppError.badRequest('A callback can be asked for only when no one was free.');
  if (row.callbackAt) throw AppError.conflict('You already left a note for this request.');
  const [updated] = await db.update(helpRequests)
    .set({ callbackNote: note, callbackAt: new Date() })
    .where(and(eq(helpRequests.id, row.id), isNull(helpRequests.callbackAt)))
    .returning();
  if (!updated) throw AppError.conflict('You already left a note for this request.');
  await auditLog(row.tenantId, 'update', 'help_request', row.id, null, { callback: true }, userId);
  return clientView(updated);
}

// ── Staff (Firm -> Help) ───────────────────────────────────────────────────

export interface QueueItem {
  id: string;
  status: HelpRequestStatus;
  tenantId: string;
  companyName: string;
  requesterName: string;
  requesterRole: string | null;
  pagePath: string | null;
  createdAt: string;
  realerted: boolean;
  expiresAt: string;
  helperUserId: string | null;
  helperName: string | null;
  colleagueUserId: string | null;
  colleagueName: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  callbackNote: string | null;
  callbackAt: string | null;
  callbackDoneAt: string | null;
  callbackDoneByName: string | null;
  requesterEmail: string | null;
}

async function toQueueItems(rows: HelpRow[]): Promise<QueueItem[]> {
  if (rows.length === 0) return [];
  const userIds = [...new Set(rows.flatMap((r) => [r.requesterUserId, r.answeredByUserId, r.colleagueUserId, r.callbackDoneByUserId]).filter((x): x is string => !!x))];
  const tenantIds = [...new Set(rows.map((r) => r.tenantId))];
  const people = await db.select({ id: users.id, displayName: users.displayName, email: users.email, role: users.role }).from(users).where(inArray(users.id, userIds));
  const companies = await db.select({ id: tenants.id, name: tenants.name }).from(tenants).where(inArray(tenants.id, tenantIds));
  const person = new Map(people.map((p) => [p.id, p]));
  const company = new Map(companies.map((c) => [c.id, c.name]));
  const name = (id: string | null) => (id ? (person.get(id)?.displayName || person.get(id)?.email || null) : null);
  // The requester's role in the company they asked from.
  const access = await db.select({ userId: userTenantAccess.userId, tenantId: userTenantAccess.tenantId, role: userTenantAccess.role })
    .from(userTenantAccess).where(and(inArray(userTenantAccess.userId, rows.map((r) => r.requesterUserId)), inArray(userTenantAccess.tenantId, tenantIds)));
  const roleIn = (userId: string, tenantId: string) => access.find((a) => a.userId === userId && a.tenantId === tenantId)?.role ?? person.get(userId)?.role ?? null;
  return rows.map((r) => ({
    id: r.id,
    status: r.status as HelpRequestStatus,
    tenantId: r.tenantId,
    companyName: company.get(r.tenantId) ?? 'Unknown company',
    requesterName: name(r.requesterUserId) ?? 'Unknown user',
    requesterRole: roleIn(r.requesterUserId, r.tenantId),
    requesterEmail: r.callbackNote ? (person.get(r.requesterUserId)?.email ?? null) : null,
    pagePath: r.pagePath,
    createdAt: r.createdAt.toISOString(),
    realerted: !!r.realertedAt,
    expiresAt: new Date(r.createdAt.getTime() + LIVE_HELP_EXPIRE_MINUTES * MINUTE).toISOString(),
    helperUserId: r.answeredByUserId,
    helperName: name(r.answeredByUserId),
    colleagueUserId: r.colleagueUserId,
    colleagueName: name(r.colleagueUserId),
    answeredAt: r.answeredAt?.toISOString() ?? null,
    endedAt: r.endedAt?.toISOString() ?? null,
    endReason: r.endReason,
    callbackNote: r.callbackNote,
    callbackAt: r.callbackAt?.toISOString() ?? null,
    callbackDoneAt: r.callbackDoneAt?.toISOString() ?? null,
    callbackDoneByName: name(r.callbackDoneByUserId),
  }));
}

export interface HelpQueue {
  waiting: QueueItem[];
  active: QueueItem[];
  missed: QueueItem[];
  endedToday: QueueItem[];
}

export async function queue(firmId: string, now: Date = new Date()): Promise<HelpQueue> {
  const dayAgo = new Date(now.getTime() - 24 * 60 * MINUTE);
  const open = await db.select().from(helpRequests)
    .where(and(eq(helpRequests.firmId, firmId), inArray(helpRequests.status, OPEN)))
    .orderBy(helpRequests.createdAt);
  const missed = await db.select().from(helpRequests)
    .where(and(eq(helpRequests.firmId, firmId), eq(helpRequests.status, 'expired'), isNotNull(helpRequests.callbackAt), isNull(helpRequests.callbackDoneAt)))
    .orderBy(helpRequests.createdAt);
  const ended = await db.select().from(helpRequests)
    .where(and(eq(helpRequests.firmId, firmId), inArray(helpRequests.status, ['ended', 'expired', 'cancelled']), gte(helpRequests.createdAt, dayAgo)))
    .orderBy(desc(helpRequests.createdAt)).limit(100);
  const items = await toQueueItems([...open, ...missed, ...ended.filter((r) => !(r.status === 'expired' && r.callbackAt && !r.callbackDoneAt))]);
  return {
    waiting: items.filter((i) => i.status === 'waiting'),
    active: items.filter((i) => i.status === 'active'),
    missed: items.filter((i) => i.status === 'expired' && i.callbackAt && !i.callbackDoneAt),
    endedToday: items.filter((i) => !OPEN.includes(i.status) && !(i.status === 'expired' && i.callbackAt && !i.callbackDoneAt)),
  };
}

/** The sidebar badge: requests waiting plus callbacks not yet done. */
export async function waitingCount(firmId: string): Promise<{ waiting: number; realerted: number; missed: number }> {
  const [w] = await db.select({ n: count() }).from(helpRequests).where(and(eq(helpRequests.firmId, firmId), eq(helpRequests.status, 'waiting')));
  const [r] = await db.select({ n: count() }).from(helpRequests)
    .where(and(eq(helpRequests.firmId, firmId), eq(helpRequests.status, 'waiting'), isNotNull(helpRequests.realertedAt)));
  const [m] = await db.select({ n: count() }).from(helpRequests)
    .where(and(eq(helpRequests.firmId, firmId), eq(helpRequests.status, 'expired'), isNotNull(helpRequests.callbackAt), isNull(helpRequests.callbackDoneAt)));
  return { waiting: w?.n ?? 0, realerted: r?.n ?? 0, missed: m?.n ?? 0 };
}

async function requireFirmRequest(firmId: string, requestId: string): Promise<HelpRow> {
  const [row] = await db.select().from(helpRequests).where(and(eq(helpRequests.id, requestId), eq(helpRequests.firmId, firmId))).limit(1);
  if (!row) throw AppError.notFound('Help request not found');
  return row;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface Viewer {
  userId: string;
  homeTenantId: string;
  isCrossFirm: boolean;
}

/** Who a staff member is as a viewer of this company's screen. Refused when
 *  SHARE_SCOPE=tenant_and_linked and they hold no tenancy in the company. */
async function viewerFor(staffUserId: string, clientTenantId: string): Promise<Viewer> {
  const [staff] = await db.select({ tenantId: users.tenantId, isActive: users.isActive }).from(users).where(eq(users.id, staffUserId)).limit(1);
  if (!staff || staff.isActive === false) throw AppError.notFound('User not found');
  if (!(await shareService.scopePermitsViewer(staffUserId, staff.tenantId, clientTenantId))) {
    throw AppError.forbidden('This server only lets staff with access to the company view its screen.', 'HELP_SCOPE');
  }
  return {
    userId: staffUserId,
    homeTenantId: staff.tenantId,
    isCrossFirm: await shareService.computeIsCrossFirm(staffUserId, staff.tenantId, clientTenantId),
  };
}

/** Inside the caller's transaction: the session must still be live; add the
 *  viewer as approved (asking was the client's consent) and mark it active. */
async function insertViewer(tx: Tx, sessionId: string, v: Viewer): Promise<string> {
  const [session] = await tx.select({ status: shareSessions.status }).from(shareSessions).where(eq(shareSessions.id, sessionId)).limit(1).for('update');
  if (!session || (session.status !== 'pending' && session.status !== 'active')) {
    throw AppError.conflict('This request has ended.', 'HELP_NOT_WAITING');
  }
  const now = new Date();
  const [p] = await tx.insert(shareSessionParticipants).values({
    sessionId,
    viewerUserId: v.userId,
    viewerTenantId: v.homeTenantId,
    status: 'approved',
    approvedVia: 'help_request',
    isCrossFirm: v.isCrossFirm,
    approvedAt: now,
  }).onConflictDoUpdate({
    target: [shareSessionParticipants.sessionId, shareSessionParticipants.viewerUserId],
    set: { status: 'approved', approvedVia: 'help_request', isCrossFirm: v.isCrossFirm, approvedAt: now, endedAt: null },
  }).returning({ id: shareSessionParticipants.id });
  if (!p) throw AppError.internal('Could not add the viewer');
  if (session.status === 'pending') await tx.update(shareSessions).set({ status: 'active' }).where(eq(shareSessions.id, sessionId));
  return p.id;
}

/** After commit: the audit row and the nudge to the client's banner. Redis
 *  trouble here does not undo the join; the client's state poll catches up. */
async function announceViewer(sessionId: string, participantId: string, actorUserId: string, helpRequestId: string): Promise<void> {
  await shareService.audit(sessionId, 'participant_approved', { participantId, actorUserId, detail: { via: 'help_request', helpRequestId } });
  await shareRedis.touchActivity(sessionId).catch(() => undefined);
  await shareRedis.publishControl({ type: 'participant-update', sessionId }).catch(() => undefined);
}

/** A firm admin or staff member takes a waiting request. */
export async function join(firmId: string, staffUserId: string, requestId: string): Promise<{ participantId: string; shareSessionId: string }> {
  if (!(await serverAllowsHelp())) throw AppError.notFound('Not found');
  if (!(await isFirmHelper(firmId, staffUserId))) throw AppError.forbidden('Only the firm\'s admins and staff can join.');
  const [peek] = await db.select({ tenantId: helpRequests.tenantId }).from(helpRequests)
    .where(and(eq(helpRequests.id, requestId), eq(helpRequests.firmId, firmId))).limit(1);
  if (!peek) throw AppError.notFound('Help request not found');
  const viewer = await viewerFor(staffUserId, peek.tenantId);

  const taken = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(helpRequests)
      .where(and(eq(helpRequests.id, requestId), eq(helpRequests.firmId, firmId))).limit(1).for('update');
    if (!row) throw AppError.notFound('Help request not found');
    if (row.status !== 'waiting') {
      throw AppError.conflict(row.status === 'active' ? 'Someone else has joined this request.' : 'This request has ended.', 'HELP_NOT_WAITING');
    }
    if (row.requesterUserId === staffUserId) throw AppError.forbidden('You cannot join your own request.');
    // The company must still belong to this firm.
    const assignment = await tenantFirmAssignment.getActiveForTenant(row.tenantId);
    if (assignment?.firmId !== firmId) throw AppError.forbidden('This company is no longer a client of the firm.');
    if (!row.shareSessionId) throw AppError.conflict('This request has ended.', 'HELP_NOT_WAITING');
    const participantId = await insertViewer(tx, row.shareSessionId, viewer);
    await tx.update(helpRequests).set({ status: 'active', answeredByUserId: staffUserId, answeredAt: new Date() }).where(eq(helpRequests.id, row.id));
    return { row, participantId, shareSessionId: row.shareSessionId };
  });
  await announceViewer(taken.shareSessionId, taken.participantId, staffUserId, taken.row.id);
  await auditLog(taken.row.tenantId, 'update', 'help_request', taken.row.id, { status: 'waiting' }, { status: 'active', answeredBy: staffUserId }, staffUserId);
  return { participantId: taken.participantId, shareSessionId: taken.shareSessionId };
}

/** The joined staff member brings in one colleague from the same firm. */
export async function invite(firmId: string, staffUserId: string, requestId: string, colleagueUserId: string): Promise<{ colleagueName: string | null }> {
  const row = await requireFirmRequest(firmId, requestId);
  if (row.answeredByUserId !== staffUserId) throw AppError.forbidden('Only the staff member helping can invite a colleague.');
  if (colleagueUserId === staffUserId || colleagueUserId === row.requesterUserId) throw AppError.badRequest('Choose another colleague.');
  if (!(await isFirmHelper(firmId, colleagueUserId))) throw AppError.badRequest('Only a firm admin or staff member can be invited.');
  const viewer = await viewerFor(colleagueUserId, row.tenantId);

  const added = await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(helpRequests).where(eq(helpRequests.id, row.id)).limit(1).for('update');
    if (!locked || locked.status !== 'active' || !locked.shareSessionId) throw AppError.badRequest('This request is not in session.');
    if (locked.colleagueUserId) throw AppError.conflict('A colleague has already been invited.');
    const participantId = await insertViewer(tx, locked.shareSessionId, viewer);
    await tx.update(helpRequests).set({ colleagueUserId }).where(eq(helpRequests.id, locked.id));
    return { participantId, shareSessionId: locked.shareSessionId };
  });
  await announceViewer(added.shareSessionId, added.participantId, staffUserId, row.id);
  await auditLog(row.tenantId, 'update', 'help_request', row.id, null, { colleague: colleagueUserId }, staffUserId);
  return { colleagueName: await nameOf(colleagueUserId) };
}

export async function invitableColleagues(firmId: string, staffUserId: string): Promise<{ userId: string; name: string }[]> {
  const rows = await db.select({ userId: firmUsers.userId, displayName: users.displayName, email: users.email })
    .from(firmUsers).innerJoin(users, eq(users.id, firmUsers.userId))
    .where(and(eq(firmUsers.firmId, firmId), eq(firmUsers.isActive, true), inArray(firmUsers.firmRole, ['firm_admin', 'firm_staff']), eq(users.isActive, true)));
  return rows.filter((r) => r.userId !== staffUserId).map((r) => ({ userId: r.userId, name: r.displayName || r.email }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The viewer's socket ticket: only the helper and the invited colleague. */
export async function staffTicket(firmId: string, staffUserId: string, requestId: string): Promise<{ ticket: string; participantId: string }> {
  const row = await requireFirmRequest(firmId, requestId);
  if (row.status !== 'active' || !row.shareSessionId) throw AppError.badRequest('This request is not in session.');
  if (row.answeredByUserId !== staffUserId && row.colleagueUserId !== staffUserId) throw AppError.forbidden('You are not in this session.');
  const [p] = await db.select({ id: shareSessionParticipants.id }).from(shareSessionParticipants)
    .where(and(eq(shareSessionParticipants.sessionId, row.shareSessionId), eq(shareSessionParticipants.viewerUserId, staffUserId))).limit(1);
  if (!p) throw AppError.forbidden('You are not in this session.');
  return { ticket: await shareService.issueViewerTicket(p.id, staffUserId), participantId: p.id };
}

/** The helper ends the session; the colleague only leaves it. */
export async function staffEnd(firmId: string, staffUserId: string, requestId: string): Promise<{ ended: boolean }> {
  const row = await requireFirmRequest(firmId, requestId);
  if (row.status !== 'active') return { ended: false };
  if (row.answeredByUserId === staffUserId) {
    return { ended: await finish(row, 'active', 'ended', 'ended_by_staff', staffUserId) };
  }
  if (row.colleagueUserId === staffUserId && row.shareSessionId) {
    await shareService.leaveSession(row.shareSessionId, staffUserId);
    return { ended: false };
  }
  throw AppError.forbidden('You are not in this session.');
}

/** A staff member records that the client was called back. */
export async function markCallbackDone(firmId: string, staffUserId: string, requestId: string): Promise<void> {
  const row = await requireFirmRequest(firmId, requestId);
  if (!row.callbackAt) throw AppError.badRequest('This request has no callback note.');
  if (row.callbackDoneAt) return;
  await db.update(helpRequests).set({ callbackDoneAt: new Date(), callbackDoneByUserId: staffUserId })
    .where(and(eq(helpRequests.id, row.id), isNull(helpRequests.callbackDoneAt)));
  await auditLog(row.tenantId, 'update', 'help_request', row.id, null, { callbackDone: true }, staffUserId);
}

/** The UTC instant a calendar day starts in a time zone. */
export function zonedDayStart(day: string, timeZone: string): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d);
  const offsetAt = (at: number): number => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(new Date(at)).map((p) => [p.type, p.value]),
    );
    const asUtc = Date.UTC(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']), Number(parts['hour']), Number(parts['minute']), Number(parts['second']));
    return asUtc - at;
  };
  // Twice, so a day that starts just after a daylight-saving change lands right.
  let at = guess - offsetAt(guess);
  at = guess - offsetAt(at);
  return new Date(at);
}

function nextDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** The Firm -> Help log, newest first, with a total for paging. From and to
 *  are days on the firm's clock (its Help time zone). */
export async function log(firmId: string, q: HelpLogQuery): Promise<{ items: QueueItem[]; total: number }> {
  const { settings } = await getSettings(firmId);
  const where = [eq(helpRequests.firmId, firmId)];
  if (q.from) where.push(gte(helpRequests.createdAt, zonedDayStart(q.from, settings.timeZone)));
  if (q.to) where.push(lt(helpRequests.createdAt, zonedDayStart(nextDay(q.to), settings.timeZone)));
  if (q.tenantId) where.push(eq(helpRequests.tenantId, q.tenantId));
  if (q.outcome) where.push(eq(helpRequests.status, q.outcome));
  if (q.staffUserId) {
    where.push(sql`(${helpRequests.answeredByUserId} = ${q.staffUserId} OR ${helpRequests.colleagueUserId} = ${q.staffUserId})`);
  }
  const cond = and(...where);
  const [total] = await db.select({ n: count() }).from(helpRequests).where(cond);
  const rows = await db.select().from(helpRequests).where(cond).orderBy(desc(helpRequests.createdAt)).limit(q.limit).offset(q.offset);
  return { items: await toQueueItems(rows), total: total?.n ?? 0 };
}

// ── Sweeper ────────────────────────────────────────────────────────────────

/** Re-alert at 3 minutes, expire at 10, close requests whose session ended
 *  (idle, time limit, kill switch), and delete the log past 365 days. */
export async function sweep(now: Date = new Date()): Promise<{ realerted: number; expired: number; closed: number; purged: number }> {
  const realerted = await db.update(helpRequests).set({ realertedAt: now })
    .where(and(eq(helpRequests.status, 'waiting'), isNull(helpRequests.realertedAt), lt(helpRequests.createdAt, new Date(now.getTime() - LIVE_HELP_REALERT_MINUTES * MINUTE))))
    .returning({ id: helpRequests.id });

  const stale = await db.select().from(helpRequests)
    .where(and(eq(helpRequests.status, 'waiting'), lt(helpRequests.createdAt, new Date(now.getTime() - LIVE_HELP_EXPIRE_MINUTES * MINUTE))));
  let expired = 0;
  for (const row of stale) if (await finish(row, 'waiting', 'expired', 'no_one_joined', null)) expired += 1;

  // Open requests whose share session the engine already ended.
  const orphaned = await db.select({ req: helpRequests, sessionStatus: shareSessions.status, sessionReason: shareSessions.endedReason })
    .from(helpRequests).innerJoin(shareSessions, eq(shareSessions.id, helpRequests.shareSessionId))
    .where(and(inArray(helpRequests.status, OPEN), inArray(shareSessions.status, ['ended', 'expired', 'revoked'])));
  let closed = 0;
  for (const o of orphaned) {
    const done = await db.update(helpRequests)
      .set({ status: o.req.status === 'waiting' ? 'cancelled' : 'ended', endedAt: now, endReason: o.sessionReason ?? o.sessionStatus })
      .where(and(eq(helpRequests.id, o.req.id), inArray(helpRequests.status, OPEN))).returning({ id: helpRequests.id });
    closed += done.length;
  }

  const purged = await purgeOldRequests(now);
  return { realerted: realerted.length, expired, closed, purged };
}

/** Delete closed requests older than 365 days (never an open one). */
export async function purgeOldRequests(now: Date = new Date()): Promise<number> {
  const purged = await db.delete(helpRequests)
    .where(and(lt(helpRequests.createdAt, new Date(now.getTime() - LIVE_HELP_LOG_DAYS * 24 * 60 * MINUTE)), inArray(helpRequests.status, ['ended', 'expired', 'cancelled'])))
    .returning({ id: helpRequests.id });
  return purged.length;
}
