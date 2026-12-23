// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// POST /recurring/:id/resume (bug-fix pass 0.9.247): a stopped schedule can
// be restarted. The next date moves forward by the schedule's own frequency
// to the first date on or after today, so the dates missed while it was
// stopped are skipped (nothing posts for them). An archived schedule and one
// whose end date has passed are refused; an active one is answered unchanged.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, sessions, companies, accounts, auditLog, transactions, journalLines, contacts,
  recurringSchedules, userTenantAccess, userPermissions, transactionTags, templateTransactions,
} from '../db/schema/index.js';
import * as authService from './auth.service.js';
import * as ledger from './ledger.service.js';
import * as recurring from './recurring.service.js';
import { recurringRouter } from '../routes/recurring.routes.js';
import { errorHandler } from '../middleware/error-handler.js';

let tenantId = '', userId = '', token = '', companyId = '', bankId = '', expId = '', vendorId = '';
let server: Server | null = null;
let port = 0;

async function cleanDb() {
  if (!tenantId) return;
  await db.delete(recurringSchedules).where(eq(recurringSchedules.tenantId, tenantId));
  await db.delete(transactionTags).where(eq(transactionTags.tenantId, tenantId));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(contacts).where(eq(contacts.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tenantId));
  if (staff.length) await db.delete(sessions).where(inArray(sessions.userId, staff.map((u) => u.id)));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tenantId));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  tenantId = '';
}

function call(method: string, pathname: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

beforeEach(async () => {
  await cleanDb();
  const reg = await authService.register({
    email: `rec-resume-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    password: 'password123', displayName: 'Rec', companyName: 'Rec Co',
  });
  tenantId = reg.user.tenantId; userId = reg.user.id; token = reg.tokens.accessToken;
  companyId = (await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1))[0]!.id;
  bankId = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) }))!.id;
  expId = (await db.select().from(accounts).where(and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'expense'))).limit(1))[0]!.id;
  vendorId = (await db.insert(contacts).values({ tenantId, contactType: 'vendor', displayName: 'Landlord' }).returning())[0]!.id;

  const app = express();
  app.use(express.json());
  app.use('/api/v1/recurring', recurringRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  await cleanDb();
});


async function makeSchedule(opts: { frequency?: string; startDate: string; endDate?: string | null }) {
  const template = await ledger.postTransaction(tenantId, {
    txnType: 'expense', txnDate: '2024-01-05', contactId: vendorId, total: '80.0000',
    lines: [
      { accountId: expId, debit: '80.0000', credit: '0' },
      { accountId: bankId, debit: '0', credit: '80.0000' },
    ],
  }, userId, companyId);
  const sched = await recurring.create(tenantId, template.id, {
    frequency: opts.frequency ?? 'monthly', startDate: opts.startDate, endDate: opts.endDate ?? null,
  }, userId);
  return sched!;
}

const today = () => new Date().toISOString().slice(0, 10);
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const txnCount = async () => (await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, tenantId))).length;
const stored = async (id: string) => (await db.select().from(recurringSchedules).where(eq(recurringSchedules.id, id)))[0]!;

describe('POST /recurring/:id/resume', () => {
  it('restarts a stopped schedule on its first date on or after today and posts nothing for the missed dates', async () => {
    const sched = await makeSchedule({ startDate: '2024-01-15' });
    await recurring.deactivate(tenantId, sched.id, userId);
    expect((await stored(sched.id)).isActive).toBe(false);
    const before = await txnCount();

    const r = await call('POST', `/api/v1/recurring/${sched.id}/resume`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const next: string = r.json.schedule.nextOccurrence;
    expect(r.json.schedule.isActive).toBe(true);
    // Same day of the month as the schedule, never in the past, at most one period ahead.
    expect(next.slice(8)).toBe('15');
    // The database's CURRENT_DATE may be a day off the test's UTC date.
    expect(next >= addDays(today(), -1)).toBe(true);
    expect(next <= addDays(today(), 32)).toBe(true);

    const row = await stored(sched.id);
    expect(row.isActive).toBe(true);
    expect(row.nextOccurrence).toBe(next);
    // Nothing was posted for 2024-01-15 .. last month.
    expect(await txnCount()).toBe(before);

    // Audited, and the template now runs under the user who resumed it.
    const audits = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'recurring_schedule'), eq(auditLog.entityId, sched.id)));
    expect(audits.some((a) => JSON.stringify(a.afterData ?? '').includes('resume'))).toBe(true);
    const [tpl] = await db.select().from(templateTransactions).where(eq(templateTransactions.id, sched.templateId!));
    expect(tpl!.updatedBy).toBe(userId);
  });

  it('a weekly schedule keeps its weekday', async () => {
    const sched = await makeSchedule({ frequency: 'weekly', startDate: '2024-01-01' }); // a Monday
    await recurring.deactivate(tenantId, sched.id, userId);
    const r = await call('POST', `/api/v1/recurring/${sched.id}/resume`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const next: string = r.json.schedule.nextOccurrence;
    expect(new Date(`${next}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(next >= addDays(today(), -1)).toBe(true);
    expect(next <= addDays(today(), 7)).toBe(true);
  });

  it('a next date still ahead is kept', async () => {
    const future = addDays(today(), 40);
    const sched = await makeSchedule({ startDate: future });
    await recurring.deactivate(tenantId, sched.id, userId);
    const r = await call('POST', `/api/v1/recurring/${sched.id}/resume`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.schedule.nextOccurrence).toBe(future);
    expect(r.json.schedule.isActive).toBe(true);
  });

  it('an active schedule is answered unchanged', async () => {
    const sched = await makeSchedule({ startDate: '2024-01-15' });
    const r = await call('POST', `/api/v1/recurring/${sched.id}/resume`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.schedule.isActive).toBe(true);
    expect(r.json.schedule.nextOccurrence).toBe('2024-01-15');
    expect((await stored(sched.id)).nextOccurrence).toBe('2024-01-15');
  });

  it('an archived schedule is refused until it is unarchived', async () => {
    const sched = await makeSchedule({ startDate: '2024-01-15' });
    await recurring.deactivate(tenantId, sched.id, userId);
    await recurring.archive(tenantId, sched.id, userId);
    const r = await call('POST', `/api/v1/recurring/${sched.id}/resume`);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('RECURRING_ARCHIVED');
    expect((await stored(sched.id)).isActive).toBe(false);
  });

  it('a schedule whose end date has passed is refused and stays stopped', async () => {
    const sched = await makeSchedule({ startDate: '2024-01-15', endDate: '2024-06-30' });
    await recurring.deactivate(tenantId, sched.id, userId);
    const r = await call('POST', `/api/v1/recurring/${sched.id}/resume`);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('RECURRING_ENDED');
    const row = await stored(sched.id);
    expect(row.isActive).toBe(false);
    expect(row.nextOccurrence).toBe('2024-01-15');
  });

  it('an unknown schedule is 404', async () => {
    const r = await call('POST', '/api/v1/recurring/00000000-0000-4000-8000-000000000001/resume');
    expect(r.status).toBe(404);
  });
});
