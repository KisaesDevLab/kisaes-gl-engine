// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice > Client Portal > Settings has two switches that were stored and
// never read: "Enable reminders" and "Track when reminders are opened".
// Also here: the schedule time zone (quiet hours were always UTC), the
// built-in email wording (it said "Reply STOP", which only text messages
// understand; the line is now removed) and the {document}/{period} template aliases.

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, companies, portalContacts, portalContactCompanies, portalQuestions,
  portalSettingsPerPractice, portalSettingsPerCompany, reminderSchedules, reminderSends,
  documentRequests, auditLog,
} from '../db/schema/index.js';
import {
  createSchedule, defaultDocRequestEmailBody, defaultQuestionDigestEmail, docRequestTemplateVars,
  isInQuietHours, isValidTimeZone, renderSmsBody, renderTemplate,
  scanDocRequestReminders, scanForReminders,
} from './portal-reminders.service.js';
import { createReminderSettingsReader, openTrackingPixelHtml } from './portal-reminder-settings.js';

const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const userId = '00000000-0000-0000-0000-0000000000ab';
let tenantId = '';
let companyA = '';
let companyB = '';
let contactId = '';

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({ name: `RemSet ${stamp}`, slug: `remset-${stamp}` }).returning();
  tenantId = t!.id;
  const [a] = await db.insert(companies).values({ tenantId, businessName: 'Alder Co' }).returning();
  const [b] = await db.insert(companies).values({ tenantId, businessName: 'Birch Co' }).returning();
  companyA = a!.id;
  companyB = b!.id;
  const [pc] = await db.insert(portalContacts).values({
    tenantId, email: `rem-${stamp}@example.com`, firstName: 'Rem', status: 'active',
  }).returning();
  contactId = pc!.id;
  await db.insert(portalContactCompanies).values([
    { contactId, companyId: companyA, questionsForUsAccess: true },
    { contactId, companyId: companyB, questionsForUsAccess: true },
  ]);
  // One released, unanswered question per company, old enough for step 1.
  await db.insert(portalQuestions).values([
    { tenantId, companyId: companyA, body: 'What was this?', createdBy: userId, notifiedAt: daysAgo(5) },
    { tenantId, companyId: companyB, body: 'And this?', createdBy: userId, notifiedAt: daysAgo(5) },
  ]);
  // One outstanding document request for company A.
  await db.insert(documentRequests).values({
    tenantId, companyId: companyA, contactId, documentType: 'bank_statement',
    description: 'June bank statement', periodLabel: 'June 2026', requestedAt: daysAgo(5),
  });
  // Quiet hours start === end switches the window off, so the scans do not
  // depend on the hour the test happens to run.
  await db.insert(reminderSchedules).values([
    { tenantId, triggerType: 'unanswered_question', cadenceDays: [3, 7], quietHoursStart: 0, quietHoursEnd: 0 },
    { tenantId, triggerType: 'doc_request', cadenceDays: [3, 7], quietHoursStart: 0, quietHoursEnd: 0 },
  ]);
});

afterEach(async () => {
  await db.delete(portalSettingsPerCompany).where(eq(portalSettingsPerCompany.companyId, companyA));
  await db.delete(portalSettingsPerCompany).where(eq(portalSettingsPerCompany.companyId, companyB));
  await db.delete(portalSettingsPerPractice).where(eq(portalSettingsPerPractice.tenantId, tenantId));
});

afterAll(async () => {
  if (!tenantId) return;
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(reminderSends).where(eq(reminderSends.tenantId, tenantId));
  await db.delete(reminderSchedules).where(eq(reminderSchedules.tenantId, tenantId));
  await db.delete(documentRequests).where(eq(documentRequests.tenantId, tenantId));
  await db.delete(portalQuestions).where(eq(portalQuestions.tenantId, tenantId));
  await db.delete(portalContactCompanies).where(eq(portalContactCompanies.contactId, contactId));
  await db.delete(portalContacts).where(eq(portalContacts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

describe('"Enable reminders" stops the scheduled scans', () => {
  it('sends as before when the switch was never touched', async () => {
    const q = await scanForReminders(tenantId);
    expect(q).toHaveLength(1);
    expect(q[0]!.questionIds).toHaveLength(2);
    expect(await scanDocRequestReminders(tenantId)).toHaveLength(1);
  });

  it('finds nothing to send once the firm switches reminders off', async () => {
    await db.insert(portalSettingsPerPractice).values({ tenantId, remindersEnabled: false });
    expect(await scanForReminders(tenantId)).toEqual([]);
    expect(await scanDocRequestReminders(tenantId)).toEqual([]);
  });

  it('a company switched off is left out while the others still get reminders', async () => {
    await db.insert(portalSettingsPerCompany).values({ companyId: companyA, remindersEnabled: false });
    const q = await scanForReminders(tenantId);
    expect(q).toHaveLength(1);
    expect(q[0]!.questionIds).toHaveLength(1);
    expect(await scanDocRequestReminders(tenantId)).toEqual([]);
  });

  it('a company switched on overrides a firm that is switched off', async () => {
    await db.insert(portalSettingsPerPractice).values({ tenantId, remindersEnabled: false });
    await db.insert(portalSettingsPerCompany).values({ companyId: companyA, remindersEnabled: true });
    const q = await scanForReminders(tenantId);
    expect(q).toHaveLength(1);
    expect(q[0]!.questionIds).toHaveLength(1);
    expect(await scanDocRequestReminders(tenantId)).toHaveLength(1);
  });

  it('does not read another tenant\'s company override', async () => {
    await db.insert(portalSettingsPerCompany).values({ companyId: companyA, remindersEnabled: false });
    const reader = createReminderSettingsReader();
    const otherTenant = '00000000-0000-0000-0000-0000000000ff';
    expect(await reader.remindersEnabled(otherTenant, companyA)).toBe(true);
    expect(await reader.remindersEnabled(tenantId, companyA)).toBe(false);
  });
});

describe('"Track when reminders are opened"', () => {
  it('is on until the firm switches it off', async () => {
    expect(await createReminderSettingsReader().openTrackingEnabled(tenantId)).toBe(true);
    await db.insert(portalSettingsPerPractice).values({ tenantId, openTrackingEnabled: false });
    expect(await createReminderSettingsReader().openTrackingEnabled(tenantId)).toBe(false);
  });

  it('adds the pixel only when tracking is on', () => {
    expect(openTrackingPixelHtml('https://x.test', 'send-1', true)).toContain('/api/portal/track/send-1/open.gif');
    expect(openTrackingPixelHtml('https://x.test', 'send-1', false)).toBe('');
  });
});

describe('schedule time zone', () => {
  it('stores the zone it is given and keeps UTC when none is sent', async () => {
    const withZone = await createSchedule(tenantId, userId, {
      triggerType: 'w9_pending', cadenceDays: [3], channelStrategy: 'email_only', timezone: 'America/New_York',
    });
    const without = await createSchedule(tenantId, userId, {
      triggerType: 'w9_pending', cadenceDays: [3], channelStrategy: 'email_only',
    });
    const [a] = await db.select().from(reminderSchedules).where(eq(reminderSchedules.id, withZone.id));
    const [b] = await db.select().from(reminderSchedules).where(eq(reminderSchedules.id, without.id));
    expect(a!.timezone).toBe('America/New_York');
    expect(b!.timezone).toBe('UTC');
    // 21:00 Eastern on 15 Jan 2026 (02:00 UTC the next day) is inside the
    // New York schedule's default 20:00-08:00 quiet window.
    const ninePmEastern = new Date('2026-01-16T02:00:00Z');
    expect(isInQuietHours(ninePmEastern, a!.quietHoursStart, a!.quietHoursEnd, a!.timezone)).toBe(true);
    // 23:30 UTC is 18:30 Eastern: quiet in UTC, not yet quiet in New York.
    const earlyEvening = new Date('2026-01-15T23:30:00Z');
    expect(isInQuietHours(earlyEvening, a!.quietHoursStart, a!.quietHoursEnd, a!.timezone)).toBe(false);
    expect(isInQuietHours(earlyEvening, b!.quietHoursStart, b!.quietHoursEnd, b!.timezone)).toBe(true);
  });

  it('refuses a zone that does not exist', async () => {
    expect(isValidTimeZone('America/Chicago')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    await expect(createSchedule(tenantId, userId, {
      triggerType: 'w9_pending', cadenceDays: [3], channelStrategy: 'email_only', timezone: 'Mars/Olympus',
    })).rejects.toThrow(/time zone/i);
  });
});

describe('built-in email wording', () => {
  // Owner decision 2026-12-22: the "reply to stop reminders" line is removed
  // from the emails altogether (nothing reads a reply to an email).
  it('the document-request emails carry no "stop these reminders" line', () => {
    expect(defaultDocRequestEmailBody(true)).toBe(
      'Hi {first_name},\n\nWe need {description} for {period_label} by {due_date}. Upload it via your portal: {portal_link}',
    );
    expect(defaultDocRequestEmailBody(false)).toBe(
      'Hi {first_name},\n\nReminder: {description} for {period_label} is still outstanding (due {due_date}). Please upload via {portal_link}.',
    );
    for (const body of [defaultDocRequestEmailBody(true), defaultDocRequestEmailBody(false)]) {
      expect(body).not.toMatch(/stop/i);
      expect(body).not.toMatch(/reply/i);
    }
  });

  it('the open-questions email carries no "stop these reminders" line, in text or HTML', () => {
    const one = defaultQuestionDigestEmail('Rem', 1, 'https://x.test/portal/login', 'https://x.test/api/portal/track/s1/click');
    expect(one.text).toBe('Hi Rem,\n\nYour bookkeeper is waiting on 1 question. Sign in to your portal to respond:\n\nhttps://x.test/portal/login');
    expect(one.htmlBody).toContain('<strong>1</strong> question.');
    expect(one.htmlBody).toContain('href="https://x.test/api/portal/track/s1/click"');
    expect(one.htmlBody.endsWith('Open my portal</a></p>')).toBe(true);
    const many = defaultQuestionDigestEmail('', 3, 'https://x.test/portal/login', 'https://x.test/c');
    expect(many.text.startsWith('Hello,\n\nYour bookkeeper is waiting on 3 questions.')).toBe(true);
    for (const body of [one.text, one.htmlBody, many.text, many.htmlBody]) {
      expect(body).not.toMatch(/stop/i);
      expect(body).not.toMatch(/reply/i);
    }
  });

  it('text messages keep the STOP footer, which is read', () => {
    expect(renderSmsBody('Hi', {}, false)).toMatch(/Reply STOP to opt out\.$/);
  });
});

describe('document-request template tokens', () => {
  const vars = docRequestTemplateVars({
    firstName: 'Rem', description: 'June bank statement', periodLabel: 'June 2026',
    dueDate: '2026-07-10', portalLink: 'https://x.test/portal/login',
  });

  it('fills {document} and {period}, which the editor used to suggest', () => {
    expect(renderTemplate('Please send {document} for {period}.', vars))
      .toBe('Please send June bank statement for June 2026.');
    expect(renderSmsBody('{document} / {period}', vars, true)).toContain('June bank statement / June 2026');
  });

  it('still fills {description} and {period_label}', () => {
    expect(renderTemplate('{description} for {period_label} by {due_date}', vars))
      .toBe('June bank statement for June 2026 by 2026-07-10');
  });
});
