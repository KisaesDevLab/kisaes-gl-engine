// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A client whose books are shown in the firm's own portal (Vibe PM peer) is
// sent there by MyBooks' emails and texts; everyone else, to the MyBooks
// portal as before. And the click-tracking route lets exactly that page through.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, companies, firms, firmPeers, pmClientLinks, tenantFirmAssignments, users,
  portalContacts, portalContactCompanies, portalQuestions, portalSettingsPerCompany,
  reminderSchedules, reminderSends, documentRequests, reportInstances, auditLog,
  portalSettingsPerPractice, tenantFeatureFlags,
} from '../db/schema/index.js';

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; text: string; html: string }> }));
vi.mock('../utils/mail-transport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/mail-transport.js')>()),
  createMailTransport: () => ({
    sendMail: async (m: { to: string; text: string; html: string }) => { mail.sent.push(m); },
  }),
}));
vi.mock('./admin.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./admin.service.js')>()),
  getSmtpSettings: async () => ({
    smtpHost: 'mail.example', smtpPort: 25, smtpUser: '', smtpPass: '', smtpFrom: 'books@example.com', smtpFromName: '',
  }),
}));
const texts = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock('./sms-providers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sms-providers/index.js')>()),
  getSmsProvider: () => ({
    sendText: async (_to: string, body: string) => { texts.sent.push(body); return { success: true, messageId: 'm' }; },
  }),
}));
vi.mock('./tfa-config.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tfa-config.service.js')>();
  return { ...actual, getRawConfig: async () => ({ ...(await actual.getRawConfig()), smsProvider: 'twilio' }) };
});

import { dispatch, portalLoginLink, renderSmsBody, renderTemplate } from './portal-reminders.service.js';
import * as reminders from './portal-reminders.service.js';
import { sendQuestionNotices } from './portal-question.service.js';
import { sendReportPublishedNotice } from './portal-report-notice.service.js';
import { sendHelpRequest } from './categorize-help-request.service.js';
import { portalTrackingRouter } from '../routes/portal-tracking.routes.js';

const BASE = 'https://mybooks.example.com';
const staff = crypto.randomUUID();
let sfx = '';
let tenantId = '';
let firmId = '';
let otherFirmId = '';
let issuer = '';
let linkedCo = '';
let otherCo = '';
let contactId = '';
let userId = '';
let mybooks = '';

beforeEach(async () => {
  vi.stubEnv('PORTAL_BASE_URL', BASE);
  mail.sent.length = 0;
  texts.sent.length = 0;
  sfx = crypto.randomUUID().slice(0, 8);
  issuer = `https://files-${sfx}.example`;
  const [t] = await db.insert(tenants).values({ name: 'Link T', slug: `link-${sfx}` }).returning();
  tenantId = t!.id;
  mybooks = `${BASE}/portal/login?firm=link-${sfx}`;
  const [f] = await db.insert(firms).values({ name: 'Link F', slug: `link-f-${sfx}` }).returning();
  const [f2] = await db.insert(firms).values({ name: 'Other F', slug: `link-o-${sfx}` }).returning();
  firmId = f!.id;
  otherFirmId = f2!.id;
  await db.insert(firmPeers).values([
    { firmId, issuer, publicKeyPem: 'x', isEnabled: true },
    { firmId: otherFirmId, issuer: `https://other-${sfx}.example`, publicKeyPem: 'x', isEnabled: true },
  ]);
  await db.insert(tenantFirmAssignments).values({ tenantId, firmId, isActive: true });
  const [u] = await db.insert(users).values({
    tenantId, email: `link-${sfx}@example.com`, passwordHash: 'x', displayName: 'L', role: 'owner',
  }).returning();
  userId = u!.id;
  const [a] = await db.insert(companies).values({ tenantId, businessName: 'Linked Co' }).returning();
  const [b] = await db.insert(companies).values({ tenantId, businessName: 'Not Linked Co' }).returning();
  linkedCo = a!.id;
  otherCo = b!.id;
  const [c] = await db.insert(portalContacts).values({
    tenantId, email: `pat-${sfx}@example.com`, phone: '+14175550100', firstName: 'Pat', status: 'active',
  }).returning();
  contactId = c!.id;
  await db.insert(portalContactCompanies).values([linkedCo, otherCo].map((companyId) => ({
    contactId, companyId, financialsAccess: true, questionsForUsAccess: true, categorizeAccess: true,
  })));
  await link(linkedCo, 'cl 1&x');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.delete(reminderSends).where(eq(reminderSends.tenantId, tenantId));
  await db.delete(reminderSchedules).where(eq(reminderSchedules.tenantId, tenantId));
  await db.delete(reportInstances).where(eq(reportInstances.tenantId, tenantId));
  await db.delete(documentRequests).where(eq(documentRequests.tenantId, tenantId));
  await db.delete(portalQuestions).where(eq(portalQuestions.tenantId, tenantId));
  await db.delete(pmClientLinks).where(inArray(pmClientLinks.firmId, [firmId, otherFirmId]));
  await db.delete(firmPeers).where(inArray(firmPeers.firmId, [firmId, otherFirmId]));
  await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, tenantId));
  await db.delete(portalSettingsPerCompany).where(inArray(portalSettingsPerCompany.companyId, [linkedCo, otherCo]));
  await db.delete(portalContacts).where(eq(portalContacts.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await db.delete(firms).where(inArray(firms.id, [firmId, otherFirmId]));
});

const link = (companyId: string, pmClientId: string) =>
  db.insert(pmClientLinks).values({ firmId, pmClientId, tenantId, companyId, contactId });
const linkFor = (...companyIds: string[]) => portalLoginLink(BASE, tenantId, { contactId, companyIds });
const peerOff = () => db.update(firmPeers).set({ isEnabled: false }).where(eq(firmPeers.firmId, firmId));
const page = () => `${issuer}/bookkeeping?client=cl+1%26x`;

describe('which portal', () => {
  it('a contact of two companies, one linked and one not', async () => {
    expect(await linkFor(linkedCo)).toBe(page());
    expect(await linkFor(linkedCo, linkedCo)).toBe(page());
    expect(await linkFor(otherCo)).toBe(mybooks);
    expect(await linkFor(linkedCo, otherCo)).toBe(mybooks);
    expect(await linkFor()).toBe(mybooks);
    await link(otherCo, 'cl_2');
    // About both: no one client to name.
    expect(await linkFor(linkedCo, otherCo)).toBe(`${issuer}/bookkeeping`);
  });

  it('a company linked for two clients names neither', async () => {
    await link(linkedCo, 'cl_3');
    expect(await linkFor(linkedCo)).toBe(`${issuer}/bookkeeping`);
  });

  it('the peer turned off: back to the MyBooks portal', async () => {
    await peerOff();
    expect(await linkFor(linkedCo)).toBe(mybooks);
  });

  it.each([
    ['the tenant left the firm', () => db.update(tenantFirmAssignments).set({ isActive: false }).where(eq(tenantFirmAssignments.tenantId, tenantId))],
    ['the firm is closed', () => db.update(firms).set({ isActive: false }).where(eq(firms.id, firmId))],
    ['the contact is paused', () => db.update(portalContacts).set({ status: 'paused' }).where(eq(portalContacts.id, contactId))],
    ['the portal is paused for the company', () => db.insert(portalSettingsPerCompany).values({ companyId: linkedCo, paused: true })],
    ['the contact left the company', () => db.delete(portalContactCompanies).where(eq(portalContactCompanies.companyId, linkedCo))],
    ['the issuer is not a web address', () => db.update(firmPeers).set({ issuer: `javascript:${sfx}` }).where(eq(firmPeers.firmId, firmId))],
  ])('not when %s', async (_name, change) => {
    await change();
    expect(await linkFor(linkedCo)).toBe(mybooks);
  });

  it('another contact of the linked company, and the invitation, keep the MyBooks portal', async () => {
    expect(await portalLoginLink(BASE, tenantId, { contactId: crypto.randomUUID(), companyIds: [linkedCo] })).toBe(mybooks);
    expect(await portalLoginLink(BASE, tenantId)).toBe(mybooks);
  });

  it('a firm’s own template gets it through {portal_link}', async () => {
    expect(renderTemplate('Go to {portal_link}', { portal_link: await linkFor(linkedCo) })).toBe(`Go to ${page()}`);
  });
});

describe('each message', () => {
  const question = async (companyId: string, notifiedAt: Date | null = null) => (await db.insert(portalQuestions).values({
    tenantId, companyId, body: 'What was this?', status: 'open', createdBy: staff, assignedContactId: contactId, notifiedAt,
  }).returning())[0]!.id;
  const last = () => mail.sent.at(-1)?.text ?? '';
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

  it('a question email', async () => {
    await sendQuestionNotices(tenantId, [await question(linkedCo)], userId);
    expect(last()).toContain(page());
    await sendQuestionNotices(tenantId, [await question(linkedCo), await question(otherCo)], userId);
    expect(last()).toContain(mybooks);
  });

  it('a question reminder, about everything it lists', async () => {
    await db.insert(reminderSchedules).values({
      tenantId, triggerType: 'unanswered_question', cadenceDays: [3], quietHoursStart: 0, quietHoursEnd: 0, maxPerWeek: 99,
    });
    await question(linkedCo, daysAgo(5));
    await dispatch(tenantId);
    expect(last()).toContain(page());
    // The button is the tracked link to the same page.
    expect(mail.sent.at(-1)?.html).toContain(`/click?to=${encodeURIComponent(page())}`);
    await db.delete(reminderSends).where(eq(reminderSends.tenantId, tenantId));
    await question(otherCo, daysAgo(5));
    await dispatch(tenantId);
    expect(last()).toContain(mybooks);
  });

  it('a document request, by email and by text', async () => {
    const request = async (companyId: string) => (await db.insert(documentRequests).values({
      tenantId, companyId, contactId, documentType: 'bank_statement', description: 'Statement', periodLabel: 'May 2026',
      reminderChannel: 'sms',
    }).returning())[0]!.id;
    await reminders.forceNudgeForDocRequest(tenantId, await request(linkedCo), userId);
    expect(last()).toContain(page());
    await reminders.forceNudgeForDocRequest(tenantId, await request(otherCo), userId);
    expect(last()).toContain(mybooks);

    await db.insert(tenantFeatureFlags).values({ tenantId, flagKey: 'DOC_REQUEST_SMS_V1', enabled: true });
    await db.insert(portalSettingsPerPractice).values({ tenantId, smsOutboundEnabled: true });
    await reminders.sendOpenerForDocRequest(tenantId, await request(linkedCo));
    expect(texts.sent.at(-1)).toContain(`${issuer}/bookkeeping`);
    await reminders.sendOpenerForDocRequest(tenantId, await request(otherCo));
    expect(texts.sent.at(-1)).toContain(mybooks);
  });

  it('a text too long for the client’s name in the link keeps the link', () => {
    const portal_link = 'https://files.example-cpa.com/bookkeeping?client=11111111-1111-4111-8111-111111111111';
    const say = (what: string, multi = false) => renderSmsBody(`Hi, please upload ${what}: {portal_link}`, { portal_link }, multi);
    expect(say('a receipt')).toContain(`${portal_link} Reply STOP`);
    const long = 'the December bank statement for your operating account';
    expect(say(long)).toContain('https://files.example-cpa.com/bookkeeping Reply STOP');
    expect(say(long).length).toBeLessThanOrEqual(160);
    expect(say(long, true)).toContain(portal_link);
  });

  it('a published report', async () => {
    const publish = async (companyId: string) => {
      const [r] = await db.insert(reportInstances).values({
        tenantId, companyId, periodStart: '2026-04-01', periodEnd: '2026-06-30', status: 'published', createdBy: userId,
      } as typeof reportInstances.$inferInsert).returning();
      await sendReportPublishedNotice(tenantId, r!.id, userId);
    };
    await publish(linkedCo);
    expect(last()).toContain(page());
    await publish(otherCo);
    expect(last()).toContain(mybooks);
  });

  it('a request to categorize', async () => {
    await db.insert(tenantFeatureFlags).values({ tenantId, flagKey: 'PORTAL_CATEGORIZE_V1', enabled: true });
    const ask = (companyId: string) => sendHelpRequest(tenantId, companyId, userId, {
      contactIds: [contactId], channels: ['email'], confirmEmpty: true,
    });
    await ask(linkedCo);
    expect(last()).toContain(page());
    await ask(otherCo);
    expect(last()).toContain(mybooks);
  });
});

describe('the click-tracking route', () => {
  const click = async (to: string, sendId?: string) => {
    const id = sendId ?? (await db.insert(reminderSends).values({ tenantId, contactId, channel: 'email' }).returning())[0]!.id;
    const app = express();
    app.use('/', portalTrackingRouter);
    const server = http.createServer(app);
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      const res = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/track/${id}/click?to=${encodeURIComponent(to)}`,
        { redirect: 'manual' },
      );
      return res.status === 302 ? res.headers.get('location') : res.status;
    } finally {
      server.close();
    }
  };

  it('opens the firm’s own page, and the MyBooks portal as before', async () => {
    expect(await click(page())).toBe(page());
    expect(await click(mybooks)).toBe(mybooks);
  });

  it('after the peer is turned off, an old email opens the MyBooks portal', async () => {
    await peerOff();
    expect(await click(page())).toBe(mybooks);
  });

  it('refuses every other address', async () => {
    for (const to of [
      `https://other-${sfx}.example/bookkeeping`, // another firm's peer
      'https://evil.example.com/bookkeeping',
      `${issuer}/login?next=https://evil.example.com`,
      `${issuer}.evil.example.com/bookkeeping`,
      `https://${new URL(issuer).host}@evil.example.com/bookkeeping`,
      `https://me@${new URL(issuer).host}/bookkeeping`,
      `http://${new URL(issuer).host}/bookkeeping`,
      'javascript:alert(1)',
      '',
    ]) expect(await click(to), to).toBe(400);
  });

  it('a send nobody knows opens only the MyBooks portal', async () => {
    expect(await click(page(), crypto.randomUUID())).toBe(400);
    expect(await click(page(), 'not-an-id')).toBe(400);
    expect(await click(mybooks, 'not-an-id')).toBe(mybooks);
  });
});
