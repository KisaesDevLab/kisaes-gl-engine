// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A W-9 request on an install with no mail (or SMS) service only writes a
// line to the server log. The answer used to look exactly like a real send,
// so the 1099 Center said "Sent via email". It now says what really went
// out, and no longer hides a failed text behind a successful email.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, contacts, w9Requests, auditLog } from '../db/schema/index.js';

const state = vi.hoisted(() => ({
  smtpHost: '' as string,
  smsProvider: null as string | null,
  smsOk: true,
  mailSent: [] as string[],
}));

vi.mock('./admin.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./admin.service.js')>();
  return {
    ...actual,
    getSmtpSettings: async () => ({
      ...(await actual.getSmtpSettings()),
      smtpHost: state.smtpHost,
    }),
  };
});
vi.mock('../utils/mail-transport.js', () => ({
  createMailTransport: () => ({
    sendMail: async (m: { to: string }) => { state.mailSent.push(m.to); },
  }),
}));
vi.mock('./tfa-config.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tfa-config.service.js')>();
  return {
    ...actual,
    getRawConfig: async () => ({ ...(await actual.getRawConfig()), smsProvider: state.smsProvider }),
  };
});
vi.mock('./sms-providers/index.js', () => ({
  getSmsProvider: () => ({
    sendText: async () => (state.smsOk ? { success: true } : { success: false, error: 'number not reachable' }),
  }),
}));

import { requestW9 } from './portal-1099.service.js';

const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const userId = '00000000-0000-0000-0000-0000000000ac';
let tenantId = '';
let vendorId = '';

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({ name: `W9 ${stamp}`, slug: `w9req-${stamp}` }).returning();
  tenantId = t!.id;
  const [v] = await db.insert(contacts).values({ tenantId, contactType: 'vendor', displayName: 'Vera Vendor' }).returning();
  vendorId = v!.id;
});

afterAll(async () => {
  if (!tenantId) return;
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(w9Requests).where(eq(w9Requests.tenantId, tenantId));
  await db.delete(contacts).where(eq(contacts.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

beforeEach(() => {
  state.smtpHost = '';
  state.smsProvider = null;
  state.smsOk = true;
  state.mailSent = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const ask = (over: { email?: string; phone?: string }) => requestW9({
  tenantId, bookkeeperUserId: userId, contactId: vendorId, baseUrl: 'https://books.test', ...over,
});

describe('requestW9: says what really went out', () => {
  it('reports nothing delivered when no mail or SMS service is set up', async () => {
    const res = await ask({ email: 'vera@example.com', phone: '+15555550100' });
    // Old fields keep their meaning for existing callers.
    expect(res.channels).toEqual(['email', 'sms']);
    expect(res.requestId).toBeTruthy();
    // New: neither message reached anyone.
    expect(res.viaEmailStub).toBe(true);
    expect(res.viaSmsStub).toBe(true);
    expect(res.delivered).toEqual([]);
    expect(res.smsError).toBeUndefined();
    expect(state.mailSent).toEqual([]);

    const logs = await db.select().from(auditLog).where(eq(auditLog.entityId, res.requestId));
    expect(logs[0]!.afterData).toMatchObject({ viaEmailStub: true, viaSmsStub: true });
  });

  it('reports the email as delivered when a mail service exists', async () => {
    state.smtpHost = 'smtp.example.test';
    const res = await ask({ email: 'vera@example.com' });
    expect(res).toMatchObject({ channels: ['email'], delivered: ['email'], viaEmailStub: false, viaSmsStub: false });
    expect(state.mailSent).toEqual(['vera@example.com']);
  });

  it('tells the caller when the email went out but the text failed', async () => {
    state.smtpHost = 'smtp.example.test';
    state.smsProvider = 'twilio';
    state.smsOk = false;
    const res = await ask({ email: 'vera@example.com', phone: '+15555550100' });
    expect(res.channels).toEqual(['email']);
    expect(res.delivered).toEqual(['email']);
    expect(res.smsError).toBe('number not reachable');
  });

  it('still refuses when the text was the only channel and it failed', async () => {
    state.smsProvider = 'twilio';
    state.smsOk = false;
    await expect(ask({ phone: '+15555550100' })).rejects.toThrow(/SMS delivery failed: number not reachable/);
  });
});
