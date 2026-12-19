// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Screen share — service tests: scope, the participant ticket gate (a
// participant that is not `approved` never gets a WS ticket, so the gateway
// relays nothing to it), expiry, limits, audit and enablement. Sessions are
// created and joined by Live Help now; the code-and-approve flow is gone, so
// viewers are added the way Live Help's join adds them (addViewer).
//
// Redis is mocked in-memory (tickets/bytes/counters); Postgres is the real
// shared test database.

import { describe, it, expect, vi, beforeAll } from 'vitest';
import { randomUUID } from 'node:crypto';

process.env['SHARE_ENABLED'] = 'true';

// ── In-memory Redis stand-in ────────────────────────────────────────────────
const tickets = new Map<string, unknown>();
const activity = new Map<string, number>();
const bytes = new Map<string, number>();
export const controlMessages: unknown[] = [];

vi.mock('./share-redis.js', () => ({
  issueTicket: vi.fn(async (payload: unknown) => {
    const t = randomUUID();
    tickets.set(t, payload);
    return t;
  }),
  consumeTicket: vi.fn(async (t: string) => {
    const p = tickets.get(t) ?? null;
    tickets.delete(t);
    return p;
  }),
  touchActivity: vi.fn(async (id: string) => {
    activity.set(id, Date.now());
  }),
  lastActivityAt: vi.fn(async (id: string) => activity.get(id) ?? null),
  addBytes: vi.fn(async (id: string, n: number) => {
    const t = (bytes.get(id) ?? 0) + n;
    bytes.set(id, t);
    return t;
  }),
  getBytes: vi.fn(async (id: string) => bytes.get(id) ?? 0),
  refreshPresence: vi.fn(async () => undefined),
  hasPresence: vi.fn(async () => true),
  cacheSnapshot: vi.fn(async () => undefined),
  getCachedSnapshot: vi.fn(async () => null),
  purgeSessionKeys: vi.fn(async () => undefined),
  publishControl: vi.fn(async (msg: unknown) => {
    controlMessages.push(msg);
  }),
}));

const shareService = await import('./share.service.js');
const { db } = await import('../../db/index.js');
const schema = await import('../../db/schema/index.js');
const { eq, and } = await import('drizzle-orm');

// ── Seed helpers ────────────────────────────────────────────────────────────

async function seedTenant(name: string) {
  const [t] = await db
    .insert(schema.tenants)
    .values({ name, slug: `share-test-${randomUUID().slice(0, 13)}` })
    .returning();
  return t!;
}

async function seedUser(tenantId: string, role = 'owner') {
  const [u] = await db
    .insert(schema.users)
    .values({
      tenantId,
      email: `share-${randomUUID().slice(0, 8)}@test.local`,
      passwordHash: 'x',
      role,
      userType: 'staff',
      isActive: true,
    })
    .returning();
  return u!;
}

/** A viewer in the session, as Live Help's join records one. */
async function addViewer(sessionId: string, viewer: { id: string; tenantId: string }, status: 'approved' | 'requested' = 'approved') {
  const [p] = await db
    .insert(schema.shareSessionParticipants)
    .values({
      sessionId,
      viewerUserId: viewer.id,
      viewerTenantId: viewer.tenantId,
      status,
      approvedVia: 'help_request',
      isCrossFirm: viewer.tenantId !== firmA.id,
      approvedAt: status === 'approved' ? new Date() : null,
    })
    .returning();
  if (status === 'approved') {
    await db.update(schema.shareSessions).set({ status: 'active' }).where(eq(schema.shareSessions.id, sessionId));
  }
  return p!;
}

let firmA: { id: string };
let firmB: { id: string };
let sharer: { id: string; tenantId: string };
let sameFirmViewer: { id: string; tenantId: string };
let crossFirmViewer: { id: string; tenantId: string };

beforeAll(async () => {
  firmA = await seedTenant('Share Test Firm A');
  firmB = await seedTenant('Share Test Firm B');
  sharer = await seedUser(firmA.id);
  sameFirmViewer = await seedUser(firmA.id, 'accountant');
  crossFirmViewer = await seedUser(firmB.id);
});

// ── Cross-firm + entity scope (14.4) ────────────────────────────────────────

describe('scope computation', () => {
  it('same home tenant is never cross-firm', async () => {
    expect(await shareService.computeIsCrossFirm(sameFirmViewer.id, firmA.id, firmA.id)).toBe(false);
  });

  it('a different tenant with no tenancy is cross-firm', async () => {
    expect(await shareService.computeIsCrossFirm(crossFirmViewer.id, firmB.id, firmA.id)).toBe(true);
  });

  it('an active user_tenant_access row clears cross-firm', async () => {
    const linked = await seedUser(firmB.id);
    await db.insert(schema.userTenantAccess).values({ userId: linked.id, tenantId: firmA.id, isActive: true });
    expect(await shareService.computeIsCrossFirm(linked.id, firmB.id, firmA.id)).toBe(false);
  });

});

// ── Lifecycle + participant state machine (14.5, 14.6, structural 14.7) ────

describe('session lifecycle', () => {
  it('creates a session, gates tickets on approval, lets a viewer leave, ends idempotently', async () => {
    const created = await shareService.createSession(sharer.id, firmA.id, {});
    const row = await db.query.shareSessions.findFirst({ where: eq(schema.shareSessions.id, created.sessionId) });
    expect(row!.status).toBe('pending');
    // No code exists any more: the column holds 64 random hex characters.
    expect(row!.joinCodeHash).toMatch(/^[0-9a-f]{64}$/);

    // The sharer's ticket is the sharer's alone (4.9).
    expect(await shareService.issueSharerTicket(created.sessionId, sharer.id)).toBeTruthy();
    await expect(shareService.issueSharerTicket(created.sessionId, sameFirmViewer.id)).rejects.toThrow(/only the sharer/i);

    // A participant that is not approved never gets a ticket (14.7 gate).
    const waiting = await addViewer(created.sessionId, crossFirmViewer, 'requested');
    await expect(shareService.issueViewerTicket(waiting.id, crossFirmViewer.id)).rejects.toThrow(/not yet approved/i);

    // An approved viewer does, and only for themselves.
    const p = await addViewer(created.sessionId, sameFirmViewer);
    expect(await shareService.issueViewerTicket(p.id, sameFirmViewer.id)).toBeTruthy();
    await expect(shareService.issueViewerTicket(p.id, crossFirmViewer.id)).rejects.toThrow(/not found/i);

    // Leaving closes that viewer's ticket path.
    await shareService.leaveSession(created.sessionId, sameFirmViewer.id);
    await expect(shareService.issueViewerTicket(p.id, sameFirmViewer.id)).rejects.toThrow(/cannot join/i);

    // End is idempotent, and no ticket is issued afterwards.
    await shareService.endSession(created.sessionId, 'ended_by_sharer', sharer.id);
    await shareService.endSession(created.sessionId, 'ended_by_sharer', sharer.id);
    const ended = await db.query.shareSessions.findFirst({ where: eq(schema.shareSessions.id, created.sessionId) });
    expect(ended!.status).toBe('ended');
    await expect(shareService.issueSharerTicket(created.sessionId, sharer.id)).rejects.toThrow(/ended/i);
  });

  it('sweeps expired sessions', async () => {
    const created = await shareService.createSession(sharer.id, firmA.id, {});
    await db
      .update(schema.shareSessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.shareSessions.id, created.sessionId));
    await shareService.sweepExpiredSessions();
    const row = await db.query.shareSessions.findFirst({ where: eq(schema.shareSessions.id, created.sessionId) });
    expect(row!.status).toBe('expired');
  });

  it('byte cap ends the session with an audit trail (13.6)', async () => {
    const created = await shareService.createSession(sharer.id, firmA.id, {});
    const over = 200 * 1024 * 1024;
    expect(await shareService.enforceByteCap(created.sessionId, over)).toBe(true);
    const row = await db.query.shareSessions.findFirst({ where: eq(schema.shareSessions.id, created.sessionId) });
    expect(row!.status).toBe('ended');
    const auditRows = await db.query.shareSessionAudit.findMany({
      where: and(
        eq(schema.shareSessionAudit.sessionId, created.sessionId),
        eq(schema.shareSessionAudit.event, 'limit_breached'),
      ),
    });
    expect(auditRows.length).toBe(1);
  });

  it('per-user disable ends live sessions as sharer AND viewer (13.9)', async () => {
    const created = await shareService.createSession(sharer.id, firmA.id, {});
    const victim = await seedUser(firmA.id);
    const reqd = { participantId: (await addViewer(created.sessionId, victim)).id };

    await shareService.setUserShareAllowed(victim.id, false, sharer.id);
    const p = await db.query.shareSessionParticipants.findFirst({
      where: eq(schema.shareSessionParticipants.id, reqd.participantId),
    });
    expect(p!.status).toBe('ejected');
    // Feature is now invisible to the disabled user (2.8 posture).
    expect(await shareService.shareEnabledFor(victim.id, firmA.id)).toBe(false);
    await shareService.endSession(created.sessionId, 'ended_by_sharer', sharer.id);
  });
});

// ── Append-only audit + retention (1.10, 12.8) ─────────────────────────────

describe('audit immutability and retention', () => {
  it('blocks UPDATE and DELETE on audit rows outside the retention path', async () => {
    const created = await shareService.createSession(sharer.id, firmA.id, {});
    const auditRow = await db.query.shareSessionAudit.findFirst({
      where: eq(schema.shareSessionAudit.sessionId, created.sessionId),
    });
    expect(auditRow).toBeTruthy();
    // Drizzle wraps the Postgres error; the trigger message rides `cause`.
    const messageChain = (err: unknown): string =>
      `${String(err)} ${String((err as { cause?: unknown })?.cause ?? '')}`;
    await expect(
      db.update(schema.shareSessionAudit).set({ event: 'tampered' }).where(eq(schema.shareSessionAudit.id, auditRow!.id))
        .catch((err) => Promise.reject(new Error(messageChain(err)))),
    ).rejects.toThrow(/append-only/i);
    await expect(
      db.delete(schema.shareSessionAudit).where(eq(schema.shareSessionAudit.id, auditRow!.id))
        .catch((err) => Promise.reject(new Error(messageChain(err)))),
    ).rejects.toThrow(/append-only/i);
    await shareService.endSession(created.sessionId, 'ended_by_sharer', sharer.id);
  });

  it('the retention purge deletes old ended sessions with their audit', async () => {
    const created = await shareService.createSession(sharer.id, firmA.id, {});
    await shareService.endSession(created.sessionId, 'ended_by_sharer', sharer.id);
    await db
      .update(schema.shareSessions)
      .set({ createdAt: new Date(Date.now() - 4 * 365 * 24 * 3600_000) })
      .where(eq(schema.shareSessions.id, created.sessionId));
    const purged = await shareService.purgeExpiredAudit();
    expect(purged).toBeGreaterThanOrEqual(1);
    expect(
      await db.query.shareSessions.findFirst({ where: eq(schema.shareSessions.id, created.sessionId) }),
    ).toBeUndefined();
  });
});

// ── Enablement layering (Phase 2) ───────────────────────────────────────────

describe('enablement resolution', () => {
  it('tenant off → disabled for everyone in the tenant; user override blocks one user', async () => {
    const t = await seedTenant('Share Test Firm C');
    const u = await seedUser(t.id);
    expect(await shareService.shareEnabledFor(u.id, t.id)).toBe(true);

    await shareService.setTenantShareSettings(t.id, { enabled: false });
    expect(await shareService.shareEnabledFor(u.id, t.id)).toBe(false);

    await shareService.setTenantShareSettings(t.id, { enabled: null });
    expect(await shareService.shareEnabledFor(u.id, t.id)).toBe(true);

    await shareService.setUserShareAllowed(u.id, false, u.id);
    expect(await shareService.shareEnabledFor(u.id, t.id)).toBe(false);
  });
});
