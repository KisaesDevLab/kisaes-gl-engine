// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Document request tools. The mail transport and the text message provider
// are stubs that record who was written to.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
const out = vi.hoisted(() => ({ host: 'smtp.test', fail: false, sent: [] as Array<{ to: string; text: string }> }));
vi.mock('../services/admin.service.js', async (orig) => ({
  ...(await orig<typeof import('../services/admin.service.js')>()),
  getSmtpSettings: async () => ({ smtpHost: out.host, smtpPort: 587, smtpUser: '', smtpPass: '', smtpFrom: 'f@test.example', smtpFromName: '', source: 'db' }),
}));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async (m: { to: string; text: string }) => {
    if (out.fail) throw new Error('mailbox unavailable');
    out.sent.push({ to: m.to, text: m.text });
  } }) },
}));
vi.mock('../services/tfa-config.service.js', async (orig) => {
  const actual = await orig<typeof import('../services/tfa-config.service.js')>();
  return { ...actual, getRawConfig: async () => ({ ...(await actual.getRawConfig()), smsProvider: 'twilio' }) };
});
vi.mock('../services/sms-providers/index.js', () => ({
  getSmsProvider: () => ({ sendText: async (to: string, text: string) => { out.sent.push({ to, text }); return { success: true, providerMessageId: 'provider-id-1' }; } }),
}));

import { db, pool } from '../db/index.js';
import {
  accounts, auditLog, bankConnections, documentRequests, portalContactCompanies, portalContacts, portalReceipts, portalSettingsPerPractice,
  recurringDocumentRequests, reminderSchedules, reminderSends,
} from '../db/schema/index.js';
import { setFlag } from '../services/feature-flags.service.js';
import { setUserPermissions } from '../services/permission.service.js';
import { dispatch } from '../services/portal-reminders.service.js';
import { processDueRules } from '../services/recurring-doc-request-scheduler.service.js';
import {
  addCompany, callTool, cleanMcpDb, data, failure, makeClient, makeKey, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';

const FLAG = 'RECURRING_DOC_REQUESTS_V1' as const;

let file: TestClient;
let stranger: TestClient;
let sibling = '';
let staffId = '';
let key = '';
let ann = '';
let sid = '';
let foreign = '';

async function contact(client: TestClient, companyId: string, name: string): Promise<string> {
  const [c] = await db.insert(portalContacts).values({
    tenantId: client.tenantId, email: `${name.toLowerCase()}@example.com`, phone: `+1555000${name.length}00${name.charCodeAt(0)}`, firstName: name, status: 'active',
  }).returning();
  await db.insert(portalContactCompanies).values({ contactId: c!.id, companyId, questionsForUsAccess: true });
  return c!.id;
}

async function request(over: Partial<typeof documentRequests.$inferInsert> = {}): Promise<string> {
  const [r] = await db.insert(documentRequests).values({
    tenantId: file.tenantId, companyId: file.companyId, contactId: ann, documentType: 'bank_statement', description: 'Checking 1234',
    periodLabel: '2026-06', status: 'pending', ...over,
  }).returning();
  return r!.id;
}

async function rule(over: Partial<typeof recurringDocumentRequests.$inferInsert> = {}): Promise<string> {
  const [r] = await db.insert(recurringDocumentRequests).values({
    tenantId: file.tenantId, companyId: file.companyId, contactId: ann, documentType: 'bank_statement', description: 'Checking 1234',
    frequency: 'monthly', intervalValue: 1, dayOfMonth: 3, cadenceKind: 'frequency', nextIssueAt: ahead(20), dueDaysAfterIssue: 7, active: true, ...over,
  }).returning();
  return r!.id;
}

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const ahead = (days: number) => ago(-days);
const day = (d: Date) => d.toISOString().slice(0, 10);

const call = (name: string, args: Record<string, unknown> = {}, k = key) => callTool(k, name, { company_id: file.companyId, ...args });
const code = async (name: string, args: Record<string, unknown> = {}, k = key) => failure(await call(name, args, k))?.split(':')[0];
interface Preview { preview: Record<string, unknown>; recipient_contact_id: string; confirm_token: string }
const preview = async (name: string, args: Record<string, unknown>) => data<Preview>(await call(name, args));
async function confirmed(name: string, args: Record<string, unknown>) {
  const p = await preview(name, args);
  return data(await call(name, { ...args, confirm_token: p.confirm_token }));
}
const requestRow = async (id: string) => (await db.select().from(documentRequests).where(eq(documentRequests.id, id)))[0]!;
const ruleRow = async (id: string) => (await db.select().from(recurringDocumentRequests).where(eq(recurringDocumentRequests.id, id)))[0]!;
const writtenTo = () => [...new Set(out.sent.map((m) => m.to))];
const chase = () => db.insert(reminderSchedules).values({ tenantId: file.tenantId, triggerType: 'doc_request', cadenceDays: [1], quietHoursStart: 0, quietHoursEnd: 0 });

const ASK = () => ({ contact_id: ann, document_type: 'bank_statement', description: 'Checking 1234', period: 'June 2026', due_date: day(ahead(7)) });
const STANDING = () => ({ contact_id: ann, document_type: 'bank_statement', description: 'Checking 1234', frequency: 'monthly', day_of_month: 3 });

beforeAll(async () => {
  await cleanMcpDb();
  await setUpSystem();
  file = await makeClient('File', [FLAG]);
  stranger = await makeClient('Stranger', [FLAG]);
  sibling = await addCompany(file, 'Sibling Co');
  staffId = await makeStaff(file);
  key = await makeKey(staffId, file.tenantId, 'practice_read,practice');
  ann = await contact(file, file.companyId, 'Ann');
  await contact(file, file.companyId, 'Bobby');
  sid = await contact(file, sibling, 'Sidney');
  foreign = await contact(stranger, stranger.companyId, 'Fay-Lee');
}, 60_000);

beforeEach(async () => {
  Object.assign(out, { host: 'smtp.test', fail: false, sent: [] });
  await db.execute(sql`TRUNCATE document_requests, recurring_document_requests, reminder_sends, reminder_suppressions, reminder_schedules,
    portal_receipts, portal_settings_per_practice, bank_connections, mcp_daily_counts CASCADE`);
  await db.update(portalContacts).set({ status: 'active', lastSeenAt: null });
  await setFlag(file.tenantId, 'DOC_REQUEST_SMS_V1', { enabled: false });
});

afterAll(async () => {
  await cleanMcpDb();
  await pool.end();
});

describe('access, for every tool of the family', () => {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const READS: Array<[string, Record<string, unknown>]> = [
    ['list_document_requests', {}], ['get_document_request', { request_id: uuid }], ['list_recurring_document_requests', {}], ['list_statement_bank_connections', {}],
  ];
  const WRITES = (): Array<[string, Record<string, unknown>]> => [
    ['create_document_request', ASK()], ['remind_document_request', { request_id: uuid }], ['mark_document_request', { request_id: uuid, mark: 'received' }],
    ['cancel_document_request', { request_id: uuid }], ['create_recurring_document_request', STANDING()],
    ['update_recurring_document_request', { recurring_request_id: uuid, resume: true }], ['pause_recurring_document_request', { recurring_request_id: uuid }],
  ];
  const each = async (tools: Array<[string, Record<string, unknown>]>, k: string, want: string) => {
    for (const [name, args] of tools) expect(await code(name, args, k), name).toBe(want);
  };

  it('needs the scope, the permission, a staff role, the feature and AI consent', async () => {
    await each([...READS, ...WRITES()], await makeKey(staffId, file.tenantId, 'read,write,banking'), 'SCOPE_DENIED');
    await each(WRITES(), await makeKey(staffId, file.tenantId, 'practice_read'), 'SCOPE_DENIED');

    const id = await makeStaff(file, 'bookkeeper');
    const k = await makeKey(id, file.tenantId, 'all');
    await setUserPermissions(file.tenantId, id, { overrides: { banking: 'full', contacts: 'none' } });
    await each([...READS, ...WRITES()], k, 'PERMISSION_DENIED');
    await setUserPermissions(file.tenantId, id, { overrides: { banking: 'none', contacts: 'view' } });
    await each(WRITES(), k, 'PERMISSION_DENIED');
    expect(await code('list_document_requests', {}, k)).toBeUndefined();
    expect(await code('list_statement_bank_connections', {}, k)).toBe('PERMISSION_DENIED');

    await each(READS, await makeKey(await makeStaff(file, 'readonly'), file.tenantId, 'all'), 'PRACTICE_STAFF_ONLY');
    await each(READS, await makeKey(await makeStaff(file, 'owner', 'client'), file.tenantId, 'all'), 'FEATURE_NOT_AVAILABLE');

    await setFlag(file.tenantId, FLAG, { enabled: false });
    await each([...READS, ...WRITES()], key, 'FEATURE_OFF');
    await setFlag(file.tenantId, FLAG, { enabled: true });

    await db.execute(sql`UPDATE companies SET ai_enabled = false WHERE id = ${file.companyId}`);
    await each([...READS, ...WRITES()], key, 'AI_NOT_OPTED_IN');
    await db.execute(sql`UPDATE companies SET ai_enabled = true WHERE id = ${file.companyId}`);

    expect(await code('list_document_requests', { company_id: stranger.companyId })).toBe('ACCESS_DENIED');
    await db.execute(sql`INSERT INTO accountant_company_exclusions (user_id, company_id) VALUES (${staffId}, ${sibling})`);
    expect(await code('list_document_requests', { company_id: sibling })).toBe('ACCESS_DENIED');
    await db.execute(sql`DELETE FROM accountant_company_exclusions`);
  });

  it('never touches a request or rule of a sibling company or another client', async () => {
    const reqs = [
      await request({ companyId: sibling, contactId: sid }), await request({ companyId: null, contactId: sid }),
      await request({ tenantId: stranger.tenantId, companyId: stranger.companyId, contactId: foreign }),
    ];
    for (const id of reqs) {
      for (const name of ['get_document_request', 'remind_document_request', 'cancel_document_request']) expect(await code(name, { request_id: id }), name).toBe('REQUEST_NOT_FOUND');
      expect(await code('mark_document_request', { request_id: id, mark: 'received' })).toBe('REQUEST_NOT_FOUND');
      expect((await requestRow(id)).status).toBe('pending');
    }
    for (const id of [await rule({ companyId: sibling, contactId: sid }), await rule({ tenantId: stranger.tenantId, companyId: stranger.companyId, contactId: foreign })]) {
      expect(await code('update_recurring_document_request', { recurring_request_id: id, every: 2 })).toBe('RECURRING_REQUEST_NOT_FOUND');
      expect(await code('pause_recurring_document_request', { recurring_request_id: id })).toBe('RECURRING_REQUEST_NOT_FOUND');
      expect((await ruleRow(id)).active).toBe(true);
    }
    for (const contact_id of [sid, foreign]) {
      expect(await code('create_document_request', { ...ASK(), contact_id })).toBe('CONTACT_NOT_FOUND');
      expect(await code('create_recurring_document_request', { ...STANDING(), contact_id })).toBe('CONTACT_NOT_FOUND');
    }
    expect(data(await call('list_document_requests'))).toMatchObject({ total: 0, counts: { open: 0 } });
    expect(data(await call('list_recurring_document_requests'))).toMatchObject({ total: 0 });
    expect(out.sent).toEqual([]);
  });
});

describe('single requests', () => {
  it('asks the named contact only, now and from the scheduler later', async () => {
    await chase();
    const p = await preview('create_document_request', ASK());
    expect(p).toMatchObject({ recipient_contact_id: ann, preview: { to: { email: 'ann@example.com' }, automatic_reminders_until_received: true } });
    expect(JSON.stringify(p)).toContain('We need Checking 1234 for June 2026');
    expect(JSON.stringify(p)).not.toMatch(/https?:\/\//);
    expect(out.sent).toEqual([]);
    expect(await db.select().from(documentRequests)).toHaveLength(0);

    const r = data<{ request_id: string }>(await call('create_document_request', { ...ASK(), confirm_token: p.confirm_token }));
    expect(r).toMatchObject({ message_sent: true, sent_by: ['email'] });
    expect(await requestRow(r.request_id)).toMatchObject({ companyId: file.companyId, contactId: ann, status: 'pending', statementRouting: 'inbox' });
    expect(writtenTo()).toEqual(['ann@example.com']);

    await db.update(documentRequests).set({ requestedAt: ago(3) });
    await dispatch(file.tenantId);
    expect(out.sent).toHaveLength(2);
    expect(writtenTo()).toEqual(['ann@example.com']);
    expect(new Set((await db.select().from(reminderSends)).map((s) => s.contactId))).toEqual(new Set([ann]));
  });

  it('shows and reports a text message only when one goes out', async () => {
    const args = { ...ASK(), channel: 'both' };
    expect((await preview('create_document_request', args)).preview).not.toHaveProperty('text_message');
    await setFlag(file.tenantId, 'DOC_REQUEST_SMS_V1', { enabled: true });
    await db.insert(portalSettingsPerPractice).values({ tenantId: file.tenantId, smsOutboundEnabled: true });
    expect((await preview('create_document_request', args)).preview).toHaveProperty('text_message');
    const r = await confirmed('create_document_request', args);
    expect((r['sent_by'] as string[]).sort()).toEqual(['email', 'text']);
    const [annRow] = await db.select().from(portalContacts).where(eq(portalContacts.id, ann));
    expect(writtenTo().sort()).toEqual([annRow!.phone, 'ann@example.com'].sort());
  });

  it('writes nothing without a mail server, and does not claim a failed send', async () => {
    out.host = '';
    expect(await code('create_document_request', ASK())).toBe('EMAIL_NOT_SET_UP');
    out.host = 'smtp.test';
    out.fail = true;
    expect(await confirmed('create_document_request', ASK())).toMatchObject({ message_sent: false, sent_by: [], outcome: 'error' });
    expect(await code('create_document_request', { ...ASK(), due_date: '2026-02-31' })).toBe('INVALID_PARAMS');
  });

  it('reminds about one pending request', async () => {
    const id = await request({ requestedAt: ago(5) });
    await request({ periodLabel: '2026-05', contactId: ann });
    expect(await confirmed('remind_document_request', { request_id: id })).toMatchObject({ email_sent: true });
    expect(out.sent.map((m) => m.to)).toEqual(['ann@example.com']);
    expect(data(await call('get_document_request', { request_id: id }))).toMatchObject({ total_messages: 1, messages: [{ channel: 'email', failed: false }] });
    await db.update(portalContacts).set({ lastSeenAt: ago(1) }).where(eq(portalContacts.id, ann));
    expect(await code('remind_document_request', { request_id: id })).toBe('CONTACT_NOT_REACHABLE');
    expect(await code('remind_document_request', { request_id: await request({ periodLabel: 'x', status: 'submitted' }) })).toBe('REQUEST_NOT_PENDING');
    expect(out.sent).toHaveLength(1);
  });

  it('marks received and reviewed, and cancels, without telling the client', async () => {
    const a = await request();
    expect(data(await call('mark_document_request', { request_id: a, mark: 'received' }))).toMatchObject({ status: 'submitted', needs_review: false });
    expect(await code('cancel_document_request', { request_id: a })).toBe('CONFLICT');
    const b = await request({ status: 'submitted', submittedAt: new Date() });
    expect(data(await call('mark_document_request', { request_id: b, mark: 'reviewed' }))).toMatchObject({ needs_review: false });
    const c = await request();
    expect(data(await call('cancel_document_request', { request_id: c }))).toMatchObject({ status: 'cancelled' });
    expect((await requestRow(c)).status).toBe('cancelled');
    expect((await db.select().from(auditLog).where(eq(auditLog.entityType, 'document_request'))).every((x) => x.userId === staffId)).toBe(true);
    expect(out.sent).toEqual([]);
  });

  it('lists with filters, counts and file names, and no storage paths', async () => {
    const late = await request({ dueDate: ago(2) });
    const own = await request({ companyId: null, status: 'submitted', submittedAt: new Date() });
    await request({ companyId: sibling, contactId: sid, dueDate: ago(2) });
    await db.insert(portalReceipts).values({
      tenantId: file.tenantId, companyId: file.companyId, uploadedBy: ann, uploadedByType: 'contact', documentRequestId: own, filename: 'june.pdf',
      storageKey: 'secret/path', mimeType: 'application/pdf',
    });
    const all = await call('list_document_requests');
    expect(data(all)).toMatchObject({ total: 2, counts: { open: 1, overdue: 1, needs_review: 1 } });
    expect(JSON.stringify(all)).not.toContain('secret/path');
    expect(data(await call('list_document_requests', { overdue_only: true }))).toMatchObject({ total: 1, requests: [{ id: late, overdue: true }] });
    expect(data(await call('list_document_requests', { needs_review_only: true }))).toMatchObject({
      total: 1, requests: [{ id: own, files: [{ name: { untrusted: true, text: 'june.pdf' } }] }],
    });
  });
});

describe('two codes for one request', () => {
  it('send it once, single or recurring', async () => {
    const otherKey = await makeKey(staffId, file.tenantId, 'practice');
    for (const [name, args] of [['create_document_request', ASK()], ['create_recurring_document_request', STANDING()]] as const) {
      const token = async (k: string) => data<Preview>(await call(name, args, k)).confirm_token;
      const [first, twin, elsewhere] = [await token(key), await token(key), await token(otherKey)];
      data(await call(name, { ...args, confirm_token: first }));
      expect(await code(name, { ...args, confirm_token: twin }), name).toBe('CONFIRM_USED');
      expect(await code(name, { ...args, confirm_token: elsewhere }, otherKey), name).toBe('CHANGED_SINCE_PREVIEW');
    }
    expect(out.sent).toHaveLength(1);
    expect(await db.select().from(documentRequests)).toHaveLength(1);
    expect(await db.select().from(recurringDocumentRequests)).toHaveLength(1);
    expect((await preview('create_document_request', ASK())).preview['already_asked_and_still_open']).toHaveLength(1);
    expect((await preview('create_recurring_document_request', STANDING())).preview['already_asked_regularly']).toHaveLength(1);
  });
});

describe('a request or rule without a company, in a file with several', () => {
  it('shows only when its contact has no other company', async () => {
    const both = await contact(file, file.companyId, 'Bothby');
    await db.insert(portalContactCompanies).values({ contactId: both, companyId: sibling, questionsForUsAccess: true });
    const [mine, unclear] = [await request({ companyId: null }), await request({ companyId: null, contactId: both })];
    const [myRule, unclearRule] = [await rule({ companyId: null }), await rule({ companyId: null, contactId: both })];
    expect(data(await call('list_document_requests'))).toMatchObject({ total: 1, counts: { open: 1 }, requests: [{ id: mine }] });
    expect(data(await call('list_recurring_document_requests'))).toMatchObject({ total: 1, recurring_requests: [{ id: myRule }] });
    for (const name of ['get_document_request', 'cancel_document_request']) expect(await code(name, { request_id: unclear }), name).toBe('REQUEST_NOT_FOUND');
    expect(await code('pause_recurring_document_request', { recurring_request_id: unclearRule })).toBe('RECURRING_REQUEST_NOT_FOUND');
    await db.delete(portalContactCompanies).where(eq(portalContactCompanies.contactId, both));
  });
});

describe('recurring requests', () => {
  it('sets one up for the named contact, who alone gets each request', async () => {
    const p = await preview('create_recurring_document_request', STANDING());
    expect(p.recipient_contact_id).toBe(ann);
    expect(p.preview['next_requests_on']).toHaveLength(3);
    const r = data<{ recurring_request_id: string; next_request_on: string }>(await call('create_recurring_document_request', { ...STANDING(), confirm_token: p.confirm_token }));
    expect(r.next_request_on).toBe((p.preview['next_requests_on'] as string[])[0]);
    expect(await ruleRow(r.recurring_request_id)).toMatchObject({ companyId: file.companyId, contactId: ann, active: true });
    expect(out.sent).toEqual([]);

    await db.update(recurringDocumentRequests).set({ nextIssueAt: ago(1) });
    await processDueRules();
    expect(out.sent.map((m) => m.to)).toEqual(['ann@example.com']);
  });

  it('checks its dates', async () => {
    const { day_of_month: _d, ...noDay } = STANDING();
    expect(await code('create_recurring_document_request', noDay)).toBe('INVALID_PARAMS');
    expect(await code('create_recurring_document_request', { ...noDay, frequency: 'annually' })).toBe('INVALID_PARAMS');
    expect(await code('create_recurring_document_request', { ...STANDING(), first_request_on: day(ago(3)) })).toBe('INVALID_PARAMS');
    expect(await code('create_recurring_document_request', { ...STANDING(), ends_on: day(ago(3)) })).toBe('INVALID_PARAMS');
    const first = day(ahead(40));
    const p = await preview('create_recurring_document_request', { ...noDay, frequency: 'annually', first_request_on: first });
    expect((p.preview['next_requests_on'] as string[])[0]).toBe(first);
  });

  it('changes and pauses one, sending nothing', async () => {
    const id = await rule();
    const args = { recurring_request_id: id, description: 'Savings 9', day_of_month: 10, channel: 'email' };
    const p = await preview('update_recurring_document_request', args);
    expect(p).toMatchObject({ recipient_contact_id: ann, preview: { now: { description: 'Checking 1234' }, after: { description: 'Savings 9', day_of_month: 10 } } });
    expect((await ruleRow(id)).description).toBe('Checking 1234');
    const done = data(await call('update_recurring_document_request', { ...args, confirm_token: p.confirm_token }));
    expect(done).toMatchObject({ description: 'Savings 9', next_request_on: (p.preview['after'] as Record<string, unknown>)['next_request_on'] });
    expect(data(await call('pause_recurring_document_request', { recurring_request_id: id }))).toMatchObject({ active: false });
    expect((await ruleRow(id)).active).toBe(false);
    expect(await code('update_recurring_document_request', { recurring_request_id: id })).toBe('INVALID_PARAMS');
    expect(out.sent).toEqual([]);
  });

  it('resumes without sending the periods missed while paused', async () => {
    const id = await rule({ active: false, nextIssueAt: ago(150) });
    await confirmed('update_recurring_document_request', { recurring_request_id: id, resume: true });
    const after = await ruleRow(id);
    expect(after.active).toBe(true);
    expect(after.nextIssueAt.getTime()).toBeGreaterThan(Date.now());
    await processDueRules();
    expect(out.sent).toEqual([]);
    await db.update(recurringDocumentRequests).set({ nextIssueAt: ago(1) });
    await processDueRules();
    expect(out.sent.map((m) => m.to)).toEqual(['ann@example.com']);
    expect((await db.select().from(reminderSends)).map((s) => s.contactId)).toEqual([ann]);
    const cron = await rule({ active: false, nextIssueAt: ago(150), cadenceKind: 'cron', cronExpression: '0 9 1 * *' });
    await confirmed('update_recurring_document_request', { recurring_request_id: cron, resume: true });
    expect((await ruleRow(cron)).nextIssueAt.getTime()).toBeGreaterThan(Date.now());
    expect(await code('update_recurring_document_request', { recurring_request_id: cron, every: 2 })).toBe('CADENCE_IN_APP');
    const annual = await rule({ active: false, nextIssueAt: ago(150), frequency: 'annually', dayOfMonth: null });
    expect(await code('update_recurring_document_request', { recurring_request_id: annual, resume: true })).toBe('RESUME_IN_APP');
  });
});

describe('bank connections', () => {
  it('shows this company\'s connections and state, and no bank secrets', async () => {
    const [account] = await db.select().from(accounts).where(eq(accounts.tenantId, file.tenantId)).limit(1);
    const c = { tenantId: file.tenantId, accountId: account!.id, provider: 'plaid', accessTokenEncrypted: 'bank-secret', providerItemId: 'item-secret' };
    await db.insert(bankConnections).values([
      { ...c, companyId: file.companyId, institutionName: 'First Bank', mask: '1234', syncStatus: 'error', errorMessage: 'ITEM_LOGIN_REQUIRED' },
      { ...c, companyId: sibling, institutionName: 'Sibling Bank' },
    ]);
    const r = await call('list_statement_bank_connections');
    expect(data(r)).toMatchObject({ total: 1, connections: [{ bank: 'First Bank', last_digits: '1234', status: 'error', has_problem: true }] });
    expect(JSON.stringify(r)).not.toMatch(/secret|Sibling/);
  });
});
