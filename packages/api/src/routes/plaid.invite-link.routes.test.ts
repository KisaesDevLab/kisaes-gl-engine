// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// bank-invite-link-v1 (owner decision 2026-12-22): with no mail server the
// staff invite routes create (or renew) the invite and answer with its link
// ONCE, for the person inviting to pass on by hand. Asserted by ROUTE,
// because who receives the link is decided by the router's guards:
//   - only a caller allowed to invite gets one (read-only: 403, nothing made);
//   - never across tenants;
//   - only when nothing could be delivered (mail set up: no link);
//   - never from the list route.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, userTenantAccess, companies, sessions, auditLog, bankConnectInvites, tenantFeatureFlags,
} from '../db/schema/index.js';

const mail = vi.hoisted(() => ({ host: '', sent: [] as Array<{ to: string; text: string }> }));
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
      sendMail: async (m: { to: string; text: string }) => { mail.sent.push({ to: m.to, text: m.text }); return {}; },
    }),
  };
});

import { plaidRouter } from './plaid.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';
import * as inviteService from '../services/bank-connect-invite.service.js';

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
const tokens: Record<string, string> = {};

const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);
const HOST = 'books.example.test';
const LINK_RE = new RegExp(`^http://${HOST.replace(/\./g, '\\.')}/connect/([a-f0-9]{64})$`);

function request(method: string, pathname: string, token: string, body?: unknown) {
  return new Promise<{ status: number; json: any; raw: string }>((resolve, reject) => {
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
    email: `invlink-${label}-${suffix()}@example.com`, password: 'password123',
    displayName: `Owner ${label}`, companyName: `Invite Link ${label}`,
  });
  tenantIds.push(reg.user.tenantId);
  tokens[label] = reg.tokens.accessToken;
  await db.insert(tenantFeatureFlags).values({ tenantId: reg.user.tenantId, flagKey: 'BANK_CONNECT_INVITES_V1', enabled: true })
    .onConflictDoUpdate({ target: [tenantFeatureFlags.tenantId, tenantFeatureFlags.flagKey], set: { enabled: true } });
  return reg.user.tenantId;
}

beforeEach(async () => {
  mail.host = ''; mail.sent.length = 0;
  const tenantId = await newTenant('owner');
  await newTenant('other');

  const [ro] = await db.insert(users).values({
    tenantId, email: `ro-${suffix()}@example.com`, passwordHash: 'x', displayName: 'Readonly', role: 'readonly',
  }).returning();
  await db.insert(userTenantAccess).values({ userId: ro!.id, tenantId, role: 'readonly' });
  tokens['readonly'] = (await authService.issueSession({
    userId: ro!.id, tenantId, role: 'readonly', email: ro!.email,
  } as never)).accessToken;

  const app = express();
  app.use(express.json());
  app.use('/api/v1/plaid', plaidRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  for (const tenantId of tenantIds.splice(0)) {
    const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tenantId));
    for (const u of staff) await db.delete(sessions).where(eq(sessions.userId, u.id));
    await db.delete(bankConnectInvites).where(eq(bankConnectInvites.tenantId, tenantId));
    await db.delete(tenantFeatureFlags).where(eq(tenantFeatureFlags.tenantId, tenantId));
    await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
    await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
    await db.delete(companies).where(eq(companies.tenantId, tenantId));
    await db.delete(users).where(eq(users.tenantId, tenantId));
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  }
});

const INVITE = { recipientName: 'Cleo Client', email: 'cleo@example.com' };
const invitesOf = (tenantId: string) => db.select().from(bankConnectInvites).where(eq(bankConnectInvites.tenantId, tenantId));

describe('bank connect invites with no mail server: the link goes to the inviter, once', () => {
  it('create: 201, not delivered, a working link; the list never shows it', async () => {
    const res = await request('POST', '/api/v1/plaid/invites', tokens['owner']!, INVITE);
    expect(res.status).toBe(201);
    expect(res.json.channels).toEqual([]);
    expect(res.json.delivered).toBe(false);
    expect(res.json.notConfigured).toEqual(['email']);
    const token = LINK_RE.exec(res.json.link)?.[1];
    expect(token, `not an invite link: ${res.json.link}`).toBeTruthy();
    expect(mail.sent).toHaveLength(0);
    await expect(inviteService.loadInviteByToken(token!)).resolves.toMatchObject({ recipientName: 'Cleo Client' });

    const list = await request('GET', '/api/v1/plaid/invites', tokens['owner']!);
    expect(list.status).toBe(200);
    expect(list.json.invites).toHaveLength(1);
    expect(list.json.invites[0].sentVia).toBe('link');
    expect(list.raw).not.toContain(token!);
    expect(list.raw).not.toContain('/connect/');
    expect(list.raw).not.toContain('tokenHash');

    const audit = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantIds[0]!));
    const row = audit.find((a) => a.entityType === 'bank_connect_invite');
    expect(JSON.stringify(row!.afterData)).toContain('"linkShown":true');
    expect(JSON.stringify(audit)).not.toContain(token!);
  });

  it('read-only: 403 on create and on resend, nothing is made and no link is returned', async () => {
    const create = await request('POST', '/api/v1/plaid/invites', tokens['readonly']!, INVITE);
    expect(create.status).toBe(403);
    expect(create.raw).not.toContain('/connect/');
    expect(await invitesOf(tenantIds[0]!)).toHaveLength(0);

    const made = await request('POST', '/api/v1/plaid/invites', tokens['owner']!, INVITE);
    const token = LINK_RE.exec(made.json.link)![1]!;
    const resend = await request('POST', `/api/v1/plaid/invites/${made.json.inviteId}/resend`, tokens['readonly']!);
    expect(resend.status).toBe(403);
    expect(resend.raw).not.toContain('/connect/');
    // The link the owner was given still works: nothing was rotated.
    await expect(inviteService.loadInviteByToken(token)).resolves.toBeTruthy();
  });

  it('another tenant cannot resend the invite to get a link for it', async () => {
    const made = await request('POST', '/api/v1/plaid/invites', tokens['owner']!, INVITE);
    const token = LINK_RE.exec(made.json.link)![1]!;
    const resend = await request('POST', `/api/v1/plaid/invites/${made.json.inviteId}/resend`, tokens['other']!);
    expect(resend.status).toBe(404);
    expect(resend.raw).not.toContain('/connect/');
    await expect(inviteService.loadInviteByToken(token)).resolves.toBeTruthy();
  });

  it('resend: a new link, the old one stops working', async () => {
    const made = await request('POST', '/api/v1/plaid/invites', tokens['owner']!, INVITE);
    const oldToken = LINK_RE.exec(made.json.link)![1]!;
    const resend = await request('POST', `/api/v1/plaid/invites/${made.json.inviteId}/resend`, tokens['owner']!);
    expect(resend.status).toBe(200);
    expect(resend.json.delivered).toBe(false);
    const newToken = LINK_RE.exec(resend.json.link)![1]!;
    expect(newToken).not.toBe(oldToken);
    await expect(inviteService.loadInviteByToken(oldToken)).rejects.toThrow(/Invalid or expired link/);
    await expect(inviteService.loadInviteByToken(newToken)).resolves.toBeTruthy();
  });

  it('with a mail server the invite is emailed and the answer carries no link', async () => {
    mail.host = 'smtp.test.example';
    const res = await request('POST', '/api/v1/plaid/invites', tokens['owner']!, INVITE);
    expect(res.status).toBe(201);
    expect(res.json.channels).toEqual(['email']);
    expect(res.json.delivered).toBe(true);
    expect('link' in res.json).toBe(false);
    expect(res.raw).not.toContain('/connect/');
    expect(mail.sent).toHaveLength(1);

    const resend = await request('POST', `/api/v1/plaid/invites/${res.json.inviteId}/resend`, tokens['owner']!);
    expect(resend.status).toBe(200);
    expect(resend.json.channels).toEqual(['email']);
    expect(resend.raw).not.toContain('/connect/');
  });
});
