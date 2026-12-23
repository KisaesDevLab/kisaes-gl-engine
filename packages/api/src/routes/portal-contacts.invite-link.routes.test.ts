// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// portal-invite-link-v1 (owner decision 2026-12-22, fourth Q&A): with no mail
// server the client portal CONTACT invite (create with sendInvite, and
// Resend) is still made and its link is answered ONCE to the person who
// asked, to pass on by hand. The same behaviour as the bank connection
// invite (plaid.invite-link.routes.test.ts). Asserted by ROUTE, because who
// receives the link is decided by the router's guards:
//   - only a caller allowed to manage portal contacts gets one;
//   - never across tenants;
//   - only when no mail server is set up (mail set up: no link, even when
//     the send fails);
//   - never from the contact list or the audit log, and never logged.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'express-async-errors';
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, userTenantAccess, companies, sessions, auditLog,
  portalContacts, portalContactCompanies, portalMagicLinks,
} from '../db/schema/index.js';

const mail = vi.hoisted(() => ({ host: '', fail: false, sent: [] as Array<{ to: string; text: string }> }));
vi.mock('../services/admin.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/admin.service.js')>();
  return {
    ...actual,
    getSmtpSettings: async () => ({
      smtpHost: mail.host, smtpPort: 587, smtpUser: '', smtpPass: '',
      smtpFrom: 'books@example.com', smtpFromName: '', source: mail.host ? 'database' : 'none',
    }),
  };
});
vi.mock('../utils/mail-transport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mail-transport.js')>();
  return {
    ...actual,
    createMailTransport: () => ({
      sendMail: async (m: { to: string; text: string }) => {
        if (mail.fail) throw new Error('connection refused');
        mail.sent.push({ to: m.to, text: m.text });
        return {};
      },
    }),
  };
});

import { portalContactsRouter } from './portal-contacts.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';

interface Answer { status: number; json: any; raw: string } // eslint-disable-line @typescript-eslint/no-explicit-any

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
const companyIds: Record<string, string> = {};
const tokens: Record<string, string> = {};
let logged: string[] = [];

const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);
const HOST = 'books.example.test';
const BASE = '/api/v1/practice/portal';
const LINK_RE = new RegExp(`^http://${HOST.replace(/\./g, '\\.')}/portal/auth/verify\\?token=([a-f0-9]{64})$`);
const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

function request(method: string, pathname: string, token: string, body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        'Content-Type': 'application/json',
        Host: HOST,
        Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null, raw }); }
        catch { resolve({ status: res.statusCode ?? 0, json: raw, raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function newTenant(label: string): Promise<string> {
  const reg = await authService.register({
    email: `pinv-${label}-${suffix()}@example.com`, password: 'password123',
    displayName: `Owner ${label}`, companyName: `Portal Invite ${label}`,
  });
  tenantIds.push(reg.user.tenantId);
  tokens[label] = reg.tokens.accessToken;
  companyIds[label] = (await db.query.companies.findFirst({ where: eq(companies.tenantId, reg.user.tenantId) }))!.id;
  return reg.user.tenantId;
}

const newContact = (sendInvite: boolean) => ({
  email: `dana-${suffix()}@example.com`, firstName: 'Dana', lastName: 'Client',
  companies: [{ companyId: companyIds['owner']! }], sendInvite,
});
const linksOf = (tenantId: string) => db.select().from(portalMagicLinks).where(eq(portalMagicLinks.tenantId, tenantId));
/** The live (not used, not replaced) invitation whose hash is this token's. */
async function liveLink(token: string) {
  const rows = await db.select().from(portalMagicLinks).where(eq(portalMagicLinks.tokenHash, sha256(token)));
  return rows.find((r) => r.consumedAt === null && r.invalidatedAt === null) ?? null;
}

beforeEach(async () => {
  mail.host = ''; mail.fail = false; mail.sent.length = 0;
  delete process.env['PUBLIC_URL'];
  const tenantId = await newTenant('owner');
  await newTenant('other');

  const [ro] = await db.insert(users).values({
    tenantId, email: `ro-${suffix()}@example.com`, passwordHash: 'x', displayName: 'Readonly', role: 'readonly',
  }).returning();
  await db.insert(userTenantAccess).values({ userId: ro!.id, tenantId, role: 'readonly' });
  tokens['readonly'] = (await authService.issueSession({
    userId: ro!.id, tenantId, role: 'readonly', email: ro!.email,
  } as never)).accessToken;

  // Everything the server writes to its log while a test runs.
  logged = [];
  const keep = (...args: unknown[]) => { logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'info').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);

  const app = express();
  app.use(express.json());
  app.use(BASE, portalContactsRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  for (const tenantId of tenantIds.splice(0)) {
    const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tenantId));
    for (const u of staff) await db.delete(sessions).where(eq(sessions.userId, u.id));
    await db.delete(portalMagicLinks).where(eq(portalMagicLinks.tenantId, tenantId));
    const cs = await db.select({ id: portalContacts.id }).from(portalContacts).where(eq(portalContacts.tenantId, tenantId));
    for (const c of cs) await db.delete(portalContactCompanies).where(eq(portalContactCompanies.contactId, c.id));
    await db.delete(portalContacts).where(eq(portalContacts.tenantId, tenantId));
    await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
    await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
    await db.delete(companies).where(eq(companies.tenantId, tenantId));
    await db.delete(users).where(eq(users.tenantId, tenantId));
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  }
});

describe('portal contact invite with no mail server: the link goes to the inviter, once', () => {
  it('create with an invitation: 201, not delivered, a working link; never stored, listed, audited or logged', async () => {
    const res = await request('POST', `${BASE}/contacts`, tokens['owner']!, newContact(true));
    expect(res.status).toBe(201);
    expect(res.json.invite).toMatchObject({ sent: false, viaStub: true, delivered: false, channels: [], notConfigured: ['email'] });
    const token = LINK_RE.exec(res.json.invite.link)?.[1];
    expect(token, `not an invitation link: ${res.json.invite.link}`).toBeTruthy();
    expect(mail.sent).toHaveLength(0);

    // The link works: its hash is the one live invitation of this contact.
    const live = await liveLink(token!);
    expect(live?.contactId).toBe(res.json.id);
    // Only the hash is kept.
    expect(JSON.stringify(await linksOf(tenantIds[0]!))).not.toContain(token!);

    const list = await request('GET', `${BASE}/contacts`, tokens['owner']!);
    expect(list.status).toBe(200);
    expect(list.raw).not.toContain(token!);
    expect(list.raw).not.toContain('/portal/auth/verify');
    const one = await request('GET', `${BASE}/contacts/${res.json.id}`, tokens['owner']!);
    expect(one.raw).not.toContain(token!);

    const audit = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantIds[0]!));
    const row = audit.find((a) => a.entityType === 'portal_invite');
    expect(JSON.stringify(row!.afterData)).toContain('"linkShown":true');
    expect(JSON.stringify(row!.afterData)).toContain('"delivered":false');
    expect(row!.userId).toBeTruthy();
    expect(JSON.stringify(audit)).not.toContain(token!);

    // Nothing was written to the server log about it: no token, and no
    // "would have sent" preview either (the console stub is not used).
    expect(logged.join('\n')).not.toContain(token!);
    expect(logged.join('\n')).not.toContain('portal-mail-stub');
  });

  it('create without an invitation (the default of the screen): no invite, no link, nothing made', async () => {
    const res = await request('POST', `${BASE}/contacts`, tokens['owner']!, newContact(false));
    expect(res.status).toBe(201);
    expect(res.json.invite).toBeNull();
    expect(res.raw).not.toContain('/portal/auth/verify');
    expect(await linksOf(tenantIds[0]!)).toHaveLength(0);
  });

  it('resend: a new link, the old one stops working; audited as shown', async () => {
    const made = await request('POST', `${BASE}/contacts`, tokens['owner']!, newContact(true));
    const oldToken = LINK_RE.exec(made.json.invite.link)![1]!;
    const resend = await request('POST', `${BASE}/contacts/${made.json.id}/invite`, tokens['owner']!);
    expect(resend.status).toBe(200);
    expect(resend.json).toMatchObject({ ok: true, sent: false, viaStub: true, delivered: false, channels: [] });
    expect(resend.json.expiresAt).toBeTruthy();
    const newToken = LINK_RE.exec(resend.json.link)![1]!;
    expect(newToken).not.toBe(oldToken);
    expect(await liveLink(oldToken)).toBeNull();
    expect((await liveLink(newToken))?.contactId).toBe(made.json.id);

    const audit = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantIds[0]!));
    const rows = audit.filter((a) => a.entityType === 'portal_invite');
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(JSON.stringify(r.afterData)).toContain('"linkShown":true');
    expect(JSON.stringify(audit)).not.toContain(newToken);
    expect(logged.join('\n')).not.toContain(newToken);
  });

  it('read-only: 403 on create and on resend, nothing is made and no link is returned', async () => {
    const create = await request('POST', `${BASE}/contacts`, tokens['readonly']!, newContact(true));
    expect(create.status).toBe(403);
    expect(create.raw).not.toContain('/portal/auth/verify');
    expect(await linksOf(tenantIds[0]!)).toHaveLength(0);

    const made = await request('POST', `${BASE}/contacts`, tokens['owner']!, newContact(true));
    const token = LINK_RE.exec(made.json.invite.link)![1]!;
    const resend = await request('POST', `${BASE}/contacts/${made.json.id}/invite`, tokens['readonly']!);
    expect(resend.status).toBe(403);
    expect(resend.raw).not.toContain('/portal/auth/verify');
    // The link the owner was given still works: nothing was replaced.
    expect(await liveLink(token)).not.toBeNull();
  });

  it('another tenant cannot resend the invitation to get a link for it', async () => {
    const made = await request('POST', `${BASE}/contacts`, tokens['owner']!, newContact(true));
    const token = LINK_RE.exec(made.json.invite.link)![1]!;
    const resend = await request('POST', `${BASE}/contacts/${made.json.id}/invite`, tokens['other']!);
    expect(resend.status).toBe(404);
    expect(resend.raw).not.toContain('/portal/auth/verify');
    expect(await liveLink(token)).not.toBeNull();
  });

  it('with a mail server the invitation is emailed and the answer carries no link', async () => {
    mail.host = 'smtp.test.example';
    const res = await request('POST', `${BASE}/contacts`, tokens['owner']!, newContact(true));
    expect(res.status).toBe(201);
    expect(res.json.invite).toMatchObject({ sent: true, viaStub: false, delivered: true, channels: ['email'] });
    expect('link' in res.json.invite).toBe(false);
    expect(res.raw).not.toContain('/portal/auth/verify');
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.text).toContain('/portal/auth/verify?token=');

    const resend = await request('POST', `${BASE}/contacts/${res.json.id}/invite`, tokens['owner']!);
    expect(resend.status).toBe(200);
    expect(resend.json).toMatchObject({ sent: true, delivered: true, channels: ['email'] });
    expect('link' in resend.json).toBe(false);
    expect(resend.raw).not.toContain('/portal/auth/verify');
    expect(mail.sent).toHaveLength(2);

    const audit = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantIds[0]!));
    expect(JSON.stringify(audit)).not.toContain('linkShown');
  });

  it('a mail server that is set up but fails: not sent, and still no link', async () => {
    mail.host = 'smtp.test.example';
    mail.fail = true;
    const res = await request('POST', `${BASE}/contacts`, tokens['owner']!, newContact(true));
    expect(res.status).toBe(201);
    expect(res.json.invite).toMatchObject({ sent: false, viaStub: false, delivered: false, channels: [] });
    expect('link' in res.json.invite).toBe(false);
    expect(res.raw).not.toContain('/portal/auth/verify');
  });
});
