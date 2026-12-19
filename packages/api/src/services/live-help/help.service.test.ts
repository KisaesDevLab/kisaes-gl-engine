// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Live Help (Build Plans/LIVE_HELP_PLAN.md): a client company's user asks
// the firm for help; firm staff join from Firm -> Help. Driven through the
// two routers, so the role gates are tested with the service.

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { eq, inArray } from 'drizzle-orm';
import { liveHelpSettingsSchema, isLiveHelpOpen, LIVE_HELP_DEFAULTS, type LiveHelpSettings } from '@kis-books/shared';
import { db } from '../../db/index.js';
import {
  tenants, users, firms, firmUsers, tenantFirmAssignments, userTenantAccess, auditLog,
  firmHelpSettings, helpRequests, shareSessions, shareSessionParticipants, shareSessionAudit,
} from '../../db/schema/index.js';
import { firmsRouter } from '../../routes/firms.routes.js';
import { helpRouter } from '../../routes/help.routes.js';
import { errorHandler } from '../../middleware/error-handler.js';
import * as help from './help.service.js';

let server: Server | null = null;
let port = 0;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/firms', firmsRouter);
  app.use('/api/v1/help', helpRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server!.address() as AddressInfo).port;
      resolve();
    });
  });
});
afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

type Res = { status: number; json: any };
function call(method: string, path: string, token: string, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(data ? { 'Content-Length': String(data.length) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null }); } catch { resolve({ status: res.statusCode ?? 0, json: raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const tenantIds: string[] = [];
const firmIds: string[] = [];

async function seedTenant(name: string): Promise<string> {
  const [t] = await db.insert(tenants).values({ name, slug: `lh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }).returning();
  tenantIds.push(t!.id);
  return t!.id;
}

interface Person { id: string; token: string; tenantId: string }
async function seedUser(tenantId: string, role = 'owner', name = role, isSuperAdmin = false): Promise<Person> {
  const [u] = await db.insert(users).values({
    tenantId, email: `lh-${Date.now()}-${Math.random()}@example.com`,
    passwordHash: await bcrypt.hash('secret-123-456', 4), role, displayName: name, isSuperAdmin,
  }).returning();
  await db.insert(userTenantAccess).values({ userId: u!.id, tenantId, role });
  const token = jwt.sign({ userId: u!.id, tenantId, role, isSuperAdmin }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
  return { id: u!.id, token, tenantId };
}

async function seedFirm(name: string): Promise<string> {
  const [f] = await db.insert(firms).values({ name, slug: `lh-firm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }).returning();
  firmIds.push(f!.id);
  return f!.id;
}

async function member(firmId: string, p: Person, role: 'firm_admin' | 'firm_staff' | 'firm_readonly') {
  await db.insert(firmUsers).values({ firmId, userId: p.id, firmRole: role });
}

const ALL_DAY = { open: '00:00', close: '24:00' };
const OPEN_ALWAYS: LiveHelpSettings = {
  enabled: true, timeZone: 'UTC',
  weeklyHours: { sun: ALL_DAY, mon: ALL_DAY, tue: ALL_DAY, wed: ALL_DAY, thu: ALL_DAY, fri: ALL_DAY, sat: ALL_DAY },
  closedDates: [], contactPhone: '(555) 010-0100', contactEmail: 'help@example.com',
};

let firmId = '';
let clientTenant = '';
let client: Person;       // a user of the client company
let admin: Person;        // firm_admin
let staff: Person;        // firm_staff
let staff2: Person;       // firm_staff, the colleague
let readonly: Person;     // firm_readonly

async function cleanup() {
  if (tenantIds.length) {
    const reqs = await db.select({ s: helpRequests.shareSessionId }).from(helpRequests).where(inArray(helpRequests.tenantId, tenantIds));
    await db.delete(helpRequests).where(inArray(helpRequests.tenantId, tenantIds));
    const sids = reqs.map((r) => r.s).filter((s): s is string => !!s);
    const more = await db.select({ id: shareSessions.id }).from(shareSessions).where(inArray(shareSessions.tenantId, tenantIds));
    const all = [...new Set([...sids, ...more.map((m) => m.id)])];
    if (all.length) {
      await db.transaction(async (tx) => {
        await tx.execute((await import('drizzle-orm')).sql`select set_config('mybooks.share_audit_retention', 'on', true)`);
        await tx.delete(shareSessionAudit).where(inArray(shareSessionAudit.sessionId, all));
        await tx.delete(shareSessionParticipants).where(inArray(shareSessionParticipants.sessionId, all));
        await tx.delete(shareSessions).where(inArray(shareSessions.id, all));
      });
    }
  }
  for (const f of firmIds) {
    await db.delete(firmHelpSettings).where(eq(firmHelpSettings.firmId, f));
    await db.delete(auditLog).where(eq(auditLog.tenantId, f));
    await db.delete(firmUsers).where(eq(firmUsers.firmId, f));
    await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.firmId, f));
    await db.delete(firms).where(eq(firms.id, f));
  }
  if (tenantIds.length) {
    await db.delete(auditLog).where(inArray(auditLog.tenantId, tenantIds));
    await db.delete(userTenantAccess).where(inArray(userTenantAccess.tenantId, tenantIds));
    await db.delete(users).where(inArray(users.tenantId, tenantIds));
    await db.delete(tenants).where(inArray(tenants.id, tenantIds));
  }
  tenantIds.length = 0;
  firmIds.length = 0;
}

beforeEach(async () => {
  await cleanup();
  firmId = await seedFirm('Acme CPA');
  const firmHome = await seedTenant('Acme CPA books');
  clientTenant = await seedTenant('Harbor Bakery');
  client = await seedUser(clientTenant, 'bookkeeper', 'Rosa Diaz');
  admin = await seedUser(firmHome, 'owner', 'Ada Admin');
  staff = await seedUser(firmHome, 'accountant', 'Dana Lee');
  staff2 = await seedUser(firmHome, 'accountant', 'Jo Park');
  readonly = await seedUser(firmHome, 'readonly', 'Rae Only');
  await member(firmId, admin, 'firm_admin');
  await member(firmId, staff, 'firm_staff');
  await member(firmId, staff2, 'firm_staff');
  await member(firmId, readonly, 'firm_readonly');
  await db.insert(tenantFirmAssignments).values({ tenantId: clientTenant, firmId });
});
afterEach(cleanup);

const turnOn = (s: LiveHelpSettings = OPEN_ALWAYS) => call('PUT', `/api/v1/firms/${firmId}/help/settings`, admin.token, s);
const ask = (p: Person = client) => call('POST', '/api/v1/help/requests', p.token, { pagePath: '/banking/feed' });
const join = (p: Person, id: string) => call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/join`, p.token);
const ageRequest = (id: string, minutes: number) =>
  db.update(helpRequests).set({ createdAt: new Date(Date.now() - minutes * 60_000) }).where(eq(helpRequests.id, id));

describe('Help hours', () => {
  it('is open only when on, on an open day, between its hours, and not on a closed date', () => {
    const s: LiveHelpSettings = { ...LIVE_HELP_DEFAULTS, enabled: true, timeZone: 'America/Chicago', closedDates: ['2026-12-25'] };
    // Friday 2026-12-18 10:00 in Chicago = 16:00 UTC.
    expect(isLiveHelpOpen(s, new Date('2026-12-18T16:00:00Z'))).toBe(true);
    expect(isLiveHelpOpen(s, new Date('2026-12-18T14:59:00Z'))).toBe(false); // 08:59 local
    expect(isLiveHelpOpen(s, new Date('2026-12-18T23:00:00Z'))).toBe(false); // 17:00 local: closed
    expect(isLiveHelpOpen(s, new Date('2026-12-19T16:00:00Z'))).toBe(false); // Saturday
    expect(isLiveHelpOpen(s, new Date('2026-12-25T16:00:00Z'))).toBe(false); // closed date
    expect(isLiveHelpOpen({ ...s, enabled: false }, new Date('2026-12-18T16:00:00Z'))).toBe(false);
  });

  it('follows the firm\'s clock across a daylight-saving change', () => {
    const s: LiveHelpSettings = { ...LIVE_HELP_DEFAULTS, enabled: true, timeZone: 'America/Chicago' };
    // 09:00 Chicago is 15:00 UTC in winter and 14:00 UTC in summer.
    expect(isLiveHelpOpen(s, new Date('2026-01-05T15:00:00Z'))).toBe(true);
    expect(isLiveHelpOpen(s, new Date('2026-07-06T14:00:00Z'))).toBe(true);
    expect(isLiveHelpOpen(s, new Date('2026-07-06T13:59:00Z'))).toBe(false);
  });

  it('refuses hours that close before they open, an unknown time zone and an impossible date', () => {
    expect(liveHelpSettingsSchema.safeParse({ ...OPEN_ALWAYS, weeklyHours: { mon: { open: '17:00', close: '09:00' } } }).success).toBe(false);
    expect(liveHelpSettingsSchema.safeParse({ ...OPEN_ALWAYS, timeZone: 'Mars/Olympus' }).success).toBe(false);
    expect(liveHelpSettingsSchema.safeParse({ ...OPEN_ALWAYS, closedDates: ['2026-02-30'] }).success).toBe(false);
  });

  it('stays open through the last minute when closing at 24:00', () => {
    expect(isLiveHelpOpen(OPEN_ALWAYS, new Date('2026-12-18T23:59:30Z'))).toBe(true);
  });

  it('starts a log day at midnight on the firm\'s clock', () => {
    expect(help.zonedDayStart('2026-12-18', 'America/Chicago').toISOString()).toBe('2026-12-18T06:00:00.000Z');
    expect(help.zonedDayStart('2026-07-06', 'America/Chicago').toISOString()).toBe('2026-07-06T05:00:00.000Z');
    expect(help.zonedDayStart('2026-03-08', 'America/Chicago').toISOString()).toBe('2026-03-08T06:00:00.000Z');
  });
});

describe('Firm -> Help settings', () => {
  it('starts off; only a firm admin saves; every member reads', async () => {
    const before = await call('GET', `/api/v1/firms/${firmId}/help/settings`, staff.token);
    expect(before.status).toBe(200);
    expect(before.json.settings.enabled).toBe(false);
    expect(before.json.canEdit).toBe(false);
    expect((await call('PUT', `/api/v1/firms/${firmId}/help/settings`, staff.token, OPEN_ALWAYS)).status).toBe(403);
    expect((await turnOn()).status).toBe(200);
    const after = await call('GET', `/api/v1/firms/${firmId}/help/settings`, readonly.token);
    expect(after.json.settings.enabled).toBe(true);
    expect(after.json.openNow).toBe(true);
    expect((await call('GET', `/api/v1/firms/${firmId}/help/settings`, admin.token)).json.canEdit).toBe(true);
  });
});

describe('asking for help', () => {
  it('shows Get help only while the firm has Help on and open', async () => {
    expect((await call('GET', '/api/v1/help/state', client.token)).json.available).toBe(false);
    await turnOn();
    const state = (await call('GET', '/api/v1/help/state', client.token)).json;
    expect(state.available).toBe(true);
    expect(state.firmName).toBe('Acme CPA');
    await turnOn({ ...OPEN_ALWAYS, weeklyHours: {} });
    expect((await call('GET', '/api/v1/help/state', client.token)).json.available).toBe(false);
    const closed = await ask();
    expect(closed.status).toBe(400);
    expect(closed.json.error.code).toBe('HELP_CLOSED');
  });

  it('is refused to a company with no firm and to the firm\'s own staff', async () => {
    await turnOn();
    const loneTenant = await seedTenant('No Firm Co');
    const lone = await seedUser(loneTenant);
    expect((await call('GET', '/api/v1/help/state', lone.token)).json.available).toBe(false);
    expect((await ask(lone)).status).toBe(403);
    // A firm member working inside the client company is a helper, not an asker.
    await db.insert(userTenantAccess).values({ userId: staff.id, tenantId: clientTenant, role: 'accountant' });
    const inside = { ...staff, token: jwt.sign({ userId: staff.id, tenantId: clientTenant, role: 'accountant', isSuperAdmin: false }, process.env['JWT_SECRET']!, { expiresIn: '5m' }) };
    expect((await call('GET', '/api/v1/help/state', inside.token)).json.available).toBe(false);
    expect((await ask(inside)).status).toBe(403);
  });

  it('honours the company\'s and the user\'s screen-sharing opt-outs', async () => {
    await turnOn();
    await db.update(users).set({ shareAllowed: false }).where(eq(users.id, client.id));
    expect((await call('GET', '/api/v1/help/state', client.token)).json.available).toBe(false);
    expect((await ask()).status).toBe(404);
    await db.update(users).set({ shareAllowed: null }).where(eq(users.id, client.id));
    await db.update(tenants).set({ shareSettings: { enabled: false } }).where(eq(tenants.id, clientTenant));
    expect((await ask()).status).toBe(404);
  });

  it('opens one request per user, with a help share session', async () => {
    await turnOn();
    const first = await ask();
    expect(first.status).toBe(201);
    expect(first.json.request.status).toBe('waiting');
    const [row] = await db.select().from(helpRequests).where(eq(helpRequests.id, first.json.request.id));
    expect(row!.firmId).toBe(firmId);
    expect(row!.pagePath).toBe('/banking/feed');
    const [session] = await db.select().from(shareSessions).where(eq(shareSessions.id, row!.shareSessionId!));
    expect(session!.origin).toBe('help');
    expect(session!.sharerUserId).toBe(client.id);
    const again = await ask();
    expect(again.status).toBe(409);
  });

  it('keeps a page path to a route, never ids or a query', async () => {
    await turnOn();
    const bad = await call('POST', '/api/v1/help/requests', client.token, { pagePath: '/banking?account=123' });
    expect(bad.status).toBe(400);
  });
});

describe('joining from Firm -> Help', () => {
  it('lets a firm staff member join with no Approve step, once', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    const q = (await call('GET', `/api/v1/firms/${firmId}/help/queue`, readonly.token)).json;
    expect(q.waiting.map((w: { id: string }) => w.id)).toEqual([id]);
    expect(q.waiting[0].companyName).toBe('Harbor Bakery');
    expect(q.waiting[0].requesterName).toBe('Rosa Diaz');
    expect((await call('GET', `/api/v1/firms/${firmId}/help/waiting`, staff.token)).json.waiting).toBe(1);

    const joined = await join(staff, id);
    expect(joined.status).toBe(200);
    const [p] = await db.select().from(shareSessionParticipants).where(eq(shareSessionParticipants.id, joined.json.participantId));
    expect(p!.status).toBe('approved');
    expect(p!.approvedVia).toBe('help_request');
    expect(p!.viewerUserId).toBe(staff.id);
    const [s] = await db.select().from(shareSessions).where(eq(shareSessions.id, joined.json.shareSessionId));
    expect(s!.status).toBe('active');

    const second = await join(admin, id);
    expect(second.status).toBe(409);
    const state = (await call('GET', '/api/v1/help/state', client.token)).json;
    expect(state.request.status).toBe('active');
    expect(state.request.helperName).toBe('Dana Lee');
  });

  it('gives a request to exactly one of two staff who join at once', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    const [a, b] = await Promise.all([join(staff, id), join(admin, id)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const viewers = await db.select().from(shareSessionParticipants)
      .where(eq(shareSessionParticipants.sessionId, (a.status === 200 ? a : b).json.shareSessionId));
    expect(viewers).toHaveLength(1);
  });

  it('refuses read-only members, other firms, and a company the firm no longer has', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    expect((await join(readonly, id)).status).toBe(403);
    // Another firm's admin cannot see or take it.
    const otherFirm = await seedFirm('Other CPA');
    const otherHome = await seedTenant('Other books');
    const other = await seedUser(otherHome);
    await member(otherFirm, other, 'firm_admin');
    expect((await call('POST', `/api/v1/firms/${otherFirm}/help/requests/${id}/join`, other.token)).status).toBe(404);
    expect((await call('GET', `/api/v1/firms/${otherFirm}/help/queue`, other.token)).json.waiting).toHaveLength(0);
    expect((await join(other, id)).status).toBe(404); // not a member of Acme
    await db.update(tenantFirmAssignments).set({ isActive: false }).where(eq(tenantFirmAssignments.tenantId, clientTenant));
    expect((await join(staff, id)).status).toBe(403);
  });

  it('refuses a super admin who is not a member of the firm', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    const ownerTenant = await seedTenant('Server owner');
    const sa = await seedUser(ownerTenant, 'owner', 'Sam Super', true);
    expect((await join(sa, id)).status).toBe(403);
    expect((await db.select().from(helpRequests).where(eq(helpRequests.id, id)))[0]!.status).toBe('waiting');
  });

  it('marks a helper from outside the company as a cross-firm viewer', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    const joined = await join(staff, id);
    const [p] = await db.select().from(shareSessionParticipants).where(eq(shareSessionParticipants.id, joined.json.participantId));
    expect(p!.isCrossFirm).toBe(true);
  });

  it('refuses to join when the share session has already ended', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    const [row] = await db.select().from(helpRequests).where(eq(helpRequests.id, id));
    const share = await import('../share/share.service.js');
    await share.endSession(row!.shareSessionId!, 'sharer_disconnected');
    expect((await join(staff, id)).status).toBe(409);
    expect((await db.select().from(helpRequests).where(eq(helpRequests.id, id)))[0]!.status).toBe('waiting');
  });

  it('rejects a request id that is not a uuid with 400', async () => {
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/not-a-uuid/join`, staff.token)).status).toBe(400);
    expect((await call('POST', '/api/v1/help/requests/not-a-uuid/stop', client.token)).status).toBe(400);
  });

  it('issues socket tickets to the client and the helper, nobody else', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    expect((await call('POST', `/api/v1/help/requests/${id}/ticket`, client.token)).json.ticket).toBeTruthy();
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/ticket`, staff.token)).status).toBe(400);
    await join(staff, id);
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/ticket`, staff.token)).json.ticket).toBeTruthy();
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/ticket`, admin.token)).status).toBe(403);
    expect((await call('POST', `/api/v1/help/requests/${id}/ticket`, staff.token)).status).toBe(404);
  });
});

describe('inviting a colleague', () => {
  it('lets only the helper add one firm admin or staff member', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    await join(staff, id);
    const invite = (p: Person, userId: string) => call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/invite`, p.token, { userId });
    expect((await invite(admin, staff2.id)).status).toBe(403);           // not the helper
    expect((await invite(staff, readonly.id)).status).toBe(400);         // read-only member
    expect((await invite(staff, client.id)).status).toBe(400);           // the client
    const ok = await invite(staff, staff2.id);
    expect(ok.status).toBe(200);
    expect(ok.json.colleagueName).toBe('Jo Park');
    expect((await invite(staff, admin.id)).status).toBe(409);            // one colleague only
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/ticket`, staff2.token)).json.ticket).toBeTruthy();
    expect((await call('GET', '/api/v1/help/state', client.token)).json.request.colleagueName).toBe('Jo Park');
    // The colleague leaving does not end the session.
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/end`, staff2.token)).json.ended).toBe(false);
    expect((await db.select().from(helpRequests).where(eq(helpRequests.id, id)))[0]!.status).toBe('active');
  });
});

describe('ending', () => {
  it('lets the client cancel while waiting and stop while in session', async () => {
    await turnOn();
    const first = (await ask()).json.request.id as string;
    expect((await call('POST', `/api/v1/help/requests/${first}/stop`, client.token)).json.status).toBe('cancelled');
    const second = (await ask()).json.request.id as string;
    await join(staff, second);
    expect((await call('POST', `/api/v1/help/requests/${second}/stop`, client.token)).json.status).toBe('ended');
    const [row] = await db.select().from(helpRequests).where(eq(helpRequests.id, second));
    expect(row!.endReason).toBe('ended_by_client');
    const [s] = await db.select().from(shareSessions).where(eq(shareSessions.id, row!.shareSessionId!));
    expect(s!.status).toBe('ended');
  });

  it('lets the helper end the session', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    await join(staff, id);
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/end`, staff.token)).json.ended).toBe(true);
    expect((await db.select().from(helpRequests).where(eq(helpRequests.id, id)))[0]!.endReason).toBe('ended_by_staff');
  });
});

describe('the sweep: re-alert, expiry, callback, purge', () => {
  it('re-alerts at 3 minutes and expires at 10', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    await ageRequest(id, 4);
    await help.sweep();
    let [row] = await db.select().from(helpRequests).where(eq(helpRequests.id, id));
    expect(row!.realertedAt).not.toBeNull();
    expect(row!.status).toBe('waiting');
    expect((await call('GET', `/api/v1/firms/${firmId}/help/waiting`, staff.token)).json.realerted).toBe(1);
    await ageRequest(id, 11);
    await help.sweep();
    [row] = await db.select().from(helpRequests).where(eq(helpRequests.id, id));
    expect(row!.status).toBe('expired');
    expect((await join(staff, id)).status).toBe(409);
  });

  it('takes a callback note only after expiry, and staff mark it done', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    const note = (body: unknown) => call('POST', `/api/v1/help/requests/${id}/callback`, client.token, body);
    expect((await note({ note: 'Call me' })).status).toBe(400); // still waiting
    await ageRequest(id, 11);
    await help.sweep();
    expect((await note({ note: 'x'.repeat(501) })).status).toBe(400);
    expect((await note({ note: 'I cannot find where to reconcile my card.' })).status).toBe(200);
    expect((await note({ note: 'again' })).status).toBe(409);
    let q = (await call('GET', `/api/v1/firms/${firmId}/help/queue`, staff.token)).json;
    expect(q.missed.map((m: { id: string }) => m.id)).toEqual([id]);
    expect(q.missed[0].callbackNote).toContain('reconcile');
    expect((await call('GET', `/api/v1/firms/${firmId}/help/waiting`, staff.token)).json.missed).toBe(1);
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/callback-done`, readonly.token)).status).toBe(403);
    expect((await call('POST', `/api/v1/firms/${firmId}/help/requests/${id}/callback-done`, staff.token)).status).toBe(200);
    q = (await call('GET', `/api/v1/firms/${firmId}/help/queue`, staff.token)).json;
    expect(q.missed).toHaveLength(0);
    expect(q.endedToday[0].callbackDoneByName).toBe('Dana Lee');
  });

  it('closes a request whose session the engine ended', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    await join(staff, id);
    const [row] = await db.select().from(helpRequests).where(eq(helpRequests.id, id));
    const share = await import('../share/share.service.js');
    await share.endSession(row!.shareSessionId!, 'idle_timeout');
    await help.sweep();
    const [after] = await db.select().from(helpRequests).where(eq(helpRequests.id, id));
    expect(after!.status).toBe('ended');
    expect(after!.endReason).toBe('idle_timeout');
  });

  it('deletes the log after 365 days, never an open request', async () => {
    await turnOn();
    const id = (await ask()).json.request.id as string;
    await call('POST', `/api/v1/help/requests/${id}/stop`, client.token);
    await ageRequest(id, 366 * 24 * 60);
    await help.sweep();
    expect(await db.select().from(helpRequests).where(eq(helpRequests.id, id))).toHaveLength(0);
  });
});

describe('the log', () => {
  it('pages newest first with a total, filters, and exports CSV', async () => {
    await turnOn();
    const a = (await ask()).json.request.id as string;
    await join(staff, a);
    await call('POST', `/api/v1/help/requests/${a}/stop`, client.token);
    const b = (await ask()).json.request.id as string;
    const all = (await call('GET', `/api/v1/firms/${firmId}/help/log?limit=1`, readonly.token)).json;
    expect(all.total).toBe(2);
    expect(all.items.map((i: { id: string }) => i.id)).toEqual([b]);
    const byStaff = (await call('GET', `/api/v1/firms/${firmId}/help/log?staffUserId=${staff.id}`, staff.token)).json;
    expect(byStaff.items.map((i: { id: string }) => i.id)).toEqual([a]);
    const csv = await new Promise<string>((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port, path: `/api/v1/firms/${firmId}/help/log.csv`, headers: { Authorization: `Bearer ${staff.token}` } }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => resolve(s));
      }).on('error', reject);
    });
    expect(csv.split('\r\n')[0]).toContain('Started,Company');
    expect(csv).toContain('Harbor Bakery');
  });
});
