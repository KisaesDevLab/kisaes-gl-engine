// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Closing-date password (U-15) over HTTP: setting and changing it, the
// password gate on a closing-date change through PUT /company/settings, the
// override of a closed-period create / update / void / check with
// `closingPassword`, the audit rows it leaves, the rate limit, and that the
// password and its hash never come back out (responses, audit trail).

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { _setOwnerOnlyGatesForTests } from '../services/owner-only-gates.js';

// The owner-only rules asserted in this file are the desktop product's (owner-only-gates.ts). The tests
// named "server mode" switch to the MyBooks Online rule for their own duration.
beforeAll(() => _setOwnerOnlyGatesForTests(true));
afterAll(() => _setOwnerOnlyGatesForTests(null));
async function inServerMode<T>(fn: () => Promise<T>): Promise<T> {
  _setOwnerOnlyGatesForTests(false);
  try { return await fn(); } finally { _setOwnerOnlyGatesForTests(true); }
}
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { eq, and, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, accounts, companies, auditLog, contacts, transactions, journalLines, transactionTags,
} from '../db/schema/index.js';
import { companyRouter } from './company.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { checksRouter } from './checks.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as accountsService from '../services/accounts.service.js';
import * as closingPasswordService from '../services/closing-password.service.js';

const PASSWORD = 'closing-pass-123';

let server: Server | null = null;
let port = 0;
let tenantId = '';
let companyId = '';
let ownerId = '';
let ownerToken = '';
let bankId = '';
let revenueId = '';
let expenseId = '';

function call(method: string, path: string, body?: unknown, token = ownerToken): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = raw; }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function seedUser(role: string) {
  const [u] = await db.insert(users).values({
    tenantId, email: `${role}-${Date.now()}-${Math.random()}@example.com`,
    passwordHash: 'x', role, displayName: role,
  }).returning();
  const token = jwt.sign({ userId: u!.id, tenantId, role, isSuperAdmin: false }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
  return { id: u!.id, token };
}

const deposit = (txnDate: string, amount = '100.00', extra: Record<string, unknown> = {}) => ({
  txnType: 'deposit', txnDate, depositToAccountId: bankId,
  lines: [{ accountId: revenueId, amount }], ...extra,
});

async function setPassword() {
  const r = await call('PUT', '/api/v1/company/closing-password', { newPassword: PASSWORD });
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ closingPasswordSet: true });
}

async function auditText(): Promise<string> {
  const rows = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantId));
  return JSON.stringify(rows);
}

async function overrideRows() {
  const rows = await db.select().from(auditLog)
    .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'closing_date_override')));
  return rows.map((r) => ({
    ...r,
    after: typeof r.afterData === 'string' ? JSON.parse(r.afterData) : r.afterData as any,
  }));
}

beforeEach(async () => {
  const [t] = await db.insert(tenants).values({ name: 'Closing PW', slug: 'closing-pw-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) }).returning();
  tenantId = t!.id;
  const [c] = await db.insert(companies).values({
    tenantId, businessName: 'Closing Co', setupComplete: true, lockDate: '2026-06-30',
  }).returning();
  companyId = c!.id;
  const owner = await seedUser('owner');
  ownerId = owner.id;
  ownerToken = owner.token;
  bankId = (await accountsService.create(tenantId, { name: 'Checking', accountType: 'asset', detailType: 'bank', accountNumber: '1010' })).id;
  revenueId = (await accountsService.create(tenantId, { name: 'Sales', accountType: 'revenue', accountNumber: '4000' })).id;
  expenseId = (await accountsService.create(tenantId, { name: 'Supplies', accountType: 'expense', accountNumber: '6000' })).id;

  const app = express();
  app.use(express.json());
  app.use('/api/v1/company', companyRouter);
  app.use('/api/v1/transactions', transactionsRouter);
  app.use('/api/v1/checks', checksRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  await db.delete(transactionTags).where(eq(transactionTags.tenantId, tenantId));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(contacts).where(eq(contacts.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(users).where(inArray(users.tenantId, [tenantId]));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

describe('closing-date password: set, change, clear', () => {
  it('the owner sets it; the hash is bcrypt and never leaves the engine', async () => {
    expect((await call('GET', '/api/v1/company/closing-password')).json).toMatchObject({
      closingDate: '2026-06-30', closingPasswordSet: false,
    });
    await setPassword();

    const [row] = await db.select({ hash: companies.closingPasswordHash }).from(companies).where(eq(companies.id, companyId));
    expect(row!.hash).toMatch(/^\$2[aby]\$/);
    expect(row!.hash).not.toContain(PASSWORD);

    const status = await call('GET', '/api/v1/company/closing-password');
    expect(status.json).toMatchObject({ closingPasswordSet: true });
    for (const path of ['/api/v1/company', '/api/v1/company/settings', '/api/v1/company/closing-password']) {
      const r = await call('GET', path);
      expect(r.status).toBe(200);
      const text = JSON.stringify(r.json);
      expect(text).not.toContain('closingPasswordHash');
      expect(text).not.toContain(row!.hash!);
    }
    const audits = await auditText();
    expect(audits).not.toContain(PASSWORD);
    expect(audits).not.toContain(row!.hash!);
    expect(audits).toContain('closing_password');
  });

  it('POST /company/logo and the other company writes never return the hash', async () => {
    await setPassword();
    const [row] = await db.select({ hash: companies.closingPasswordHash }).from(companies).where(eq(companies.id, companyId));
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
    const form = new FormData();
    form.append('logo', new Blob([png], { type: 'image/png' }), 'logo.png');
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/company/logo`, {
      method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` }, body: form,
    });
    expect(res.status).toBe(200);
    const json = await res.json() as { company: Record<string, unknown> };
    expect(json.company['logoUrl']).toMatch(/^\/uploads\/logos\//);
    expect(json.company).not.toHaveProperty('closingPasswordHash');
    expect(JSON.stringify(json)).not.toContain(row!.hash!);

    const put = await call('PUT', '/api/v1/company', { businessName: 'Closing Co 2' });
    expect(put.status).toBe(200);
    expect(put.json.company).not.toHaveProperty('closingPasswordHash');
    const created = await call('POST', '/api/v1/company/create', { businessName: 'Second Co' });
    expect(created.status).toBe(201);
    expect(created.json.company).not.toHaveProperty('closingPasswordHash');

    const { updateSmtpSettings } = await import('../services/company.service.js');
    const smtp = await updateSmtpSettings(tenantId, companyId, {
      smtpHost: '', smtpPort: 587, smtpUser: '', smtpPass: 'stored-pass', smtpFrom: 'a@example.com',
    });
    expect(smtp).not.toHaveProperty('closingPasswordHash');
    expect(smtp).not.toHaveProperty('smtpPass');
  });

  it('changing or clearing needs the current password', async () => {
    await setPassword();
    const missing = await call('PUT', '/api/v1/company/closing-password', { newPassword: 'another-pass' });
    expect(missing.status).toBe(403);
    expect(missing.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
    const wrong = await call('PUT', '/api/v1/company/closing-password', { currentPassword: 'nope-nope', newPassword: 'another-pass' });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');

    const changed = await call('PUT', '/api/v1/company/closing-password', { currentPassword: PASSWORD, newPassword: 'another-pass' });
    expect(changed.json).toEqual({ closingPasswordSet: true });
    const cleared = await call('PUT', '/api/v1/company/closing-password', { currentPassword: 'another-pass', newPassword: null });
    expect(cleared.json).toEqual({ closingPasswordSet: false });
    expect((await call('GET', '/api/v1/company/closing-password')).json.closingPasswordSet).toBe(false);
  });

  it('only an owner (or super admin) sets the first password; short ones are refused', async () => {
    const short = await call('PUT', '/api/v1/company/closing-password', { newPassword: 'abc' });
    expect(short.status).toBe(400);
    // The minimum is 12 characters (closing-password-min-12): 11 is refused,
    // also as a first password given with a closing-date change.
    const eleven = await call('PUT', '/api/v1/company/closing-password', { newPassword: 'abcdefghijk' });
    expect(eleven.status).toBe(400);
    expect(eleven.json.error.code).toBe('VALIDATION_ERROR');
    expect(eleven.json.error.message).toContain('at least 12 characters');
    expect((await call('PUT', '/api/v1/company/settings', { lockDate: '2026-03-31', closingPassword: 'abcdefghijk' })).status).toBe(400);
    const accountant = await seedUser('accountant');
    const r = await call('PUT', '/api/v1/company/closing-password', { newPassword: PASSWORD }, accountant.token);
    expect(r.status).toBe(403);
    expect(['CLOSING_PASSWORD_OWNER_REQUIRED', 'PERMISSION_DENIED']).toContain(r.json.error.code);
    expect((await call('GET', '/api/v1/company/closing-password')).json.closingPasswordSet).toBe(false);
    expect((await call('PUT', '/api/v1/company/closing-password', { newPassword: 'abcdefghijkl' })).json).toEqual({ closingPasswordSet: true });
  });

  it('a password set before the 12-character minimum still unlocks; changing it needs 12', async () => {
    const old = 'oldpass8';
    await db.update(companies).set({ closingPasswordHash: await bcrypt.hash(old, 4) }).where(eq(companies.id, companyId));
    const ok = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-03-31', closingPassword: old });
    expect(ok.status).toBe(200);
    const short = await call('PUT', '/api/v1/company/closing-password', { currentPassword: old, newPassword: 'newpass-11c' });
    expect(short.status).toBe(400);
    expect((await call('PUT', '/api/v1/company/closing-password', { currentPassword: old, newPassword: 'newpass-12ch' })).status).toBe(200);
  });

  it('the service refuses a first password from a non-owner', async () => {
    await expect(closingPasswordService.setClosingPassword(tenantId, companyId, { newPassword: PASSWORD }, { userRole: 'accountant' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'CLOSING_PASSWORD_OWNER_REQUIRED' });
    await expect(closingPasswordService.setClosingPassword(tenantId, companyId, { newPassword: PASSWORD }, { userRole: 'accountant', isSuperAdmin: true }))
      .resolves.toEqual({ closingPasswordSet: true });
  });
});

describe('closing date change through PUT /company/settings', () => {
  it('without a password it works as before and stamps who and when', async () => {
    const r = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-03-31' });
    expect(r.status).toBe(200);
    expect(r.json.settings.lockDate).toBe('2026-03-31');
    const [row] = await db.select().from(companies).where(eq(companies.id, companyId));
    expect(row!.lockDateSetBy).toBe(ownerId);
    expect(row!.lockDateSetAt).toBeInstanceOf(Date);
    // An unchanged lockDate (the web settings form resends it) needs nothing.
    expect((await call('PUT', '/api/v1/company/settings', { lockDate: '2026-03-31', currency: 'USD' })).status).toBe(200);
  });

  it('with a password set, a change needs it (required / invalid / ok)', async () => {
    await setPassword();
    const none = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30' });
    expect(none.status).toBe(403);
    expect(none.json.error.code).toBe('CLOSING_PASSWORD_REQUIRED');
    const wrong = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30', closingPassword: 'wrong-one' });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
    // Other settings still save without the password.
    expect((await call('PUT', '/api/v1/company/settings', { currency: 'USD' })).status).toBe(200);

    const ok = await call('PUT', '/api/v1/company/settings', { lockDate: null, closingPassword: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.json.settings.lockDate).toBeNull();
    expect(JSON.stringify(ok.json)).not.toContain(PASSWORD);
    expect(await auditText()).not.toContain(PASSWORD);
  });

  it('a closingPassword given while none is set becomes the password (set or confirm)', async () => {
    const r = await call('PUT', '/api/v1/company/settings', { lockDate: '2025-12-31', closingPassword: PASSWORD });
    expect(r.status).toBe(200);
    expect(r.json.settings.lockDate).toBe('2025-12-31');
    expect((await call('GET', '/api/v1/company/closing-password')).json.closingPasswordSet).toBe(true);
    const wrong = await call('PUT', '/api/v1/company/settings', { lockDate: null, closingPassword: 'not-the-password' });
    expect(wrong.status).toBe(403);
    expect((await call('PUT', '/api/v1/company/settings', { lockDate: null, closingPassword: PASSWORD })).status).toBe(200);
  });

  it('two concurrent first passwords: the company row is locked, so only one wins', async () => {
    const [a, b] = await Promise.all([
      call('PUT', '/api/v1/company/settings', { lockDate: '2026-03-31', closingPassword: 'first-pass-a' }),
      db.transaction(async (tx) => {
        const { newHash } = await closingPasswordService.authorizeLockDateChange(
          tx, tenantId, companyId, 'first-pass-b', { userId: ownerId, userRole: 'owner' });
        await tx.update(companies).set({ closingPasswordHash: newHash }).where(eq(companies.id, companyId));
        return { status: 200 };
      }).catch((e: { statusCode?: number }) => ({ status: e.statusCode ?? 500 })),
    ]);
    // Whichever committed first set the password; the other then had to
    // match it, and didn't.
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    const [row] = await db.select({ hash: companies.closingPasswordHash }).from(companies).where(eq(companies.id, companyId));
    const winner = a.status === 200 ? 'first-pass-a' : 'first-pass-b';
    expect(await bcrypt.compare(winner, row!.hash!)).toBe(true);
  });

  it('PUT /company/settings rolls back the whole change when the password is wrong', async () => {
    await setPassword();
    const wrong = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30', currency: 'EUR', closingPassword: 'wrong-one' });
    expect(wrong.status).toBe(403);
    const [row] = await db.select().from(companies).where(eq(companies.id, companyId));
    expect(row!.lockDate).toBe('2026-06-30');
    expect(row!.currency).not.toBe('EUR');
  });
});

describe('posting into the closed period with closingPassword', () => {
  it('without a password set, staff confirmation still overrides (unchanged)', async () => {
    const plain = await call('POST', '/api/v1/transactions', deposit('2026-05-01'));
    expect(plain.status).toBe(423);
    expect(plain.json.error.details).toMatchObject({ canOverride: true, closingPasswordRequired: false });
    const confirmed = await call('POST', '/api/v1/transactions', deposit('2026-05-01', '100.00', { overrideConfirmed: true }));
    expect(confirmed.status).toBe(201);
  });

  it('create: 423 without, 403 wrong, 201 right; confirmation alone no longer enough; audited once', async () => {
    await setPassword();
    const plain = await call('POST', '/api/v1/transactions', deposit('2026-05-01'));
    expect(plain.status).toBe(423);
    expect(plain.json.error.code).toBe('TB_PERIOD_LOCKED');
    expect(plain.json.error.details).toMatchObject({ lockDate: '2026-06-30', canOverride: false, closingPasswordRequired: true });
    const confirmed = await call('POST', '/api/v1/transactions', deposit('2026-05-01', '100.00', { overrideConfirmed: true }));
    expect(confirmed.status).toBe(423);
    const wrong = await call('POST', '/api/v1/transactions', deposit('2026-05-01', '100.00', { closingPassword: 'wrong-pass' }));
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
    expect(await db.select().from(transactions).where(eq(transactions.tenantId, tenantId))).toHaveLength(0);

    const ok = await call('POST', '/api/v1/transactions', deposit('2026-05-01', '100.00', { closingPassword: PASSWORD }));
    expect(ok.status).toBe(201);
    const txnId = ok.json.transaction.id as string;
    const rows = await overrideRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entityId).toBe(txnId);
    expect(rows[0]!.userId).toBe(ownerId);
    expect(rows[0]!.after).toMatchObject({ method: 'password', transactionId: txnId, oldDate: null, newDate: '2026-05-01' });

    // An open date needs nothing and leaves no override row.
    expect((await call('POST', '/api/v1/transactions', deposit('2026-07-01'))).status).toBe(201);
    expect(await overrideRows()).toHaveLength(1);
    expect(await auditText()).not.toContain(PASSWORD);
  });

  it('update moving a date into the closed period and void are audited with old/new date', async () => {
    const open = await call('POST', '/api/v1/transactions', deposit('2026-07-15'));
    expect(open.status).toBe(201);
    const txnId = open.json.transaction.id as string;
    await setPassword();

    const move = { ...deposit('2026-06-15', '120.00') };
    expect((await call('PUT', `/api/v1/transactions/${txnId}`, move)).status).toBe(423);
    const moved = await call('PUT', `/api/v1/transactions/${txnId}`, { ...move, closingPassword: PASSWORD });
    expect(moved.status).toBe(200);
    let rows = await overrideRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.after).toMatchObject({ transactionId: txnId, oldDate: '2026-07-15', newDate: '2026-06-15', method: 'password' });

    expect((await call('POST', `/api/v1/transactions/${txnId}/void`, { reason: 'dup' })).status).toBe(423);
    const voided = await call('POST', `/api/v1/transactions/${txnId}/void`, { reason: 'dup', closingPassword: PASSWORD });
    expect(voided.status).toBe(200);
    rows = await overrideRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.after)).toContainEqual(expect.objectContaining({ transactionId: txnId, oldDate: '2026-06-15', newDate: null }));
    expect(await auditText()).not.toContain(PASSWORD);
  });

  it('a check dated in the closed period takes the password too', async () => {
    await setPassword();
    const check = {
      bankAccountId: bankId, payeeNameOnCheck: 'Paper Co', txnDate: '2026-04-01', amount: '25.00',
      lines: [{ accountId: expenseId, amount: '25.00' }],
    };
    expect((await call('POST', '/api/v1/checks', check)).status).toBe(423);
    expect((await call('POST', '/api/v1/checks', { ...check, closingPassword: 'wrong-pass' })).status).toBe(403);
    const ok = await call('POST', '/api/v1/checks', { ...check, closingPassword: PASSWORD });
    expect(ok.status).toBe(201);
    expect((await overrideRows())[0]!.after).toMatchObject({ method: 'password', newDate: '2026-04-01' });
  });

  it('wrong passwords are rate limited per user (429 after 10 failures)', async () => {
    await setPassword();
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', '/api/v1/transactions', deposit('2026-05-01', '1.00', { closingPassword: `wrong-${i}` }));
      expect(r.status).toBe(403);
    }
    const limited = await call('POST', '/api/v1/transactions', deposit('2026-05-01', '1.00', { closingPassword: PASSWORD }));
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('CLOSING_PASSWORD_RATE_LIMIT');
    // Requests without a password are not limited.
    expect((await call('POST', '/api/v1/transactions', deposit('2026-07-02'))).status).toBe(201);
  });
});

describe('failed closing-date password attempts are audited (closing_password_failed)', () => {
  async function failedRows() {
    const rows = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'closing_password_failed')));
    return rows.map((r) => ({ ...r, after: typeof r.afterData === 'string' ? JSON.parse(r.afterData) : r.afterData as any }));
  }

  it('a wrong password on a posting, a password change, a closing-date change and a non-owner reset', async () => {
    await setPassword();
    expect((await call('POST', '/api/v1/transactions', deposit('2026-05-01', '1.00', { closingPassword: 'wrong-post' }))).status).toBe(403);
    expect((await call('PUT', '/api/v1/company/closing-password', { currentPassword: 'wrong-current', newPassword: 'another-pass' })).status).toBe(403);
    expect((await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30', closingPassword: 'wrong-date' })).status).toBe(403);
    const accountant = await seedUser('accountant');
    await expect(closingPasswordService.resetClosingPassword(tenantId, companyId,
      { accountPassword: 'acct-pass', newPassword: null }, { userId: accountant.id, userRole: 'accountant' }))
      .rejects.toMatchObject({ code: 'CLOSING_PASSWORD_OWNER_REQUIRED' });

    const rows = await failedRows();
    expect(rows.map((r) => r.after.context).sort()).toEqual(['change_password', 'closing_date', 'posting', 'reset_not_owner']);
    const posting = rows.find((r) => r.after.context === 'posting')!;
    expect(posting.userId).toBe(ownerId);
    expect(posting.entityId).toBe(companyId);
    expect(posting.after).toMatchObject({ txnDate: '2026-05-01', transactionId: null });
    expect(rows.find((r) => r.after.context === 'reset_not_owner')!.userId).toBe(accountant.id);

    // The failures changed nothing, and no secret reached the audit trail.
    expect(await db.select().from(transactions).where(eq(transactions.tenantId, tenantId))).toHaveLength(0);
    const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
    expect(company!.lockDate).toBe('2026-06-30');
    const audits = await auditText();
    for (const secret of ['wrong-post', 'wrong-current', 'wrong-date', 'acct-pass', PASSWORD, company!.closingPasswordHash!]) {
      expect(audits).not.toContain(secret);
    }
  });

  it('a right password or no password at all leaves no failure row', async () => {
    await setPassword();
    expect((await call('POST', '/api/v1/transactions', deposit('2026-05-01'))).status).toBe(423);
    expect((await call('POST', '/api/v1/transactions', deposit('2026-05-01', '1.00', { closingPassword: PASSWORD }))).status).toBe(201);
    expect(await failedRows()).toHaveLength(0);
  });
});

describe('owner reset of a forgotten closing-date password (Q-239)', () => {
  const SIGN_IN = 'owner-sign-in-pass';

  async function giveOwnerSignInPassword() {
    await db.update(users).set({ passwordHash: await bcrypt.hash(SIGN_IN, 4) }).where(eq(users.id, ownerId));
  }

  it('the owner replaces it with their sign-in password; the old one stops working', async () => {
    await giveOwnerSignInPassword();
    await setPassword();
    const r = await call('POST', '/api/v1/company/closing-password/reset', { accountPassword: SIGN_IN, newPassword: 'fresh-pass-12345' });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ closingPasswordSet: true });

    expect((await call('POST', '/api/v1/transactions', deposit('2026-05-01', '5.00', { closingPassword: PASSWORD }))).status).toBe(403);
    expect((await call('POST', '/api/v1/transactions', deposit('2026-05-01', '5.00', { closingPassword: 'fresh-pass-12345' }))).status).toBe(201);

    const rows = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'closing_password_reset')));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).toBe(ownerId);
    const after = typeof rows[0]!.afterData === 'string' ? JSON.parse(rows[0]!.afterData) : rows[0]!.afterData;
    expect(after).toMatchObject({ closingDateProtected: true, method: 'account_password' });
    const [company] = await db.select({ hash: companies.closingPasswordHash }).from(companies).where(eq(companies.id, companyId));
    const audits = await auditText();
    for (const secret of [SIGN_IN, 'fresh-pass-12345', PASSWORD, company!.hash!]) expect(audits).not.toContain(secret);
  });

  it('newPassword null clears it', async () => {
    await giveOwnerSignInPassword();
    await setPassword();
    const r = await call('POST', '/api/v1/company/closing-password/reset', { accountPassword: SIGN_IN, newPassword: null });
    expect(r.json).toEqual({ closingPasswordSet: false });
    expect((await call('GET', '/api/v1/company/closing-password')).json.closingPasswordSet).toBe(false);
  });

  it('a wrong sign-in password is 403 ACCOUNT_PASSWORD_INVALID and changes nothing', async () => {
    await giveOwnerSignInPassword();
    await setPassword();
    const r = await call('POST', '/api/v1/company/closing-password/reset', { accountPassword: 'not-my-password', newPassword: null });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('ACCOUNT_PASSWORD_INVALID');
    expect((await call('GET', '/api/v1/company/closing-password')).json.closingPasswordSet).toBe(true);
    const failed = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'closing_password_reset_failed')));
    expect(failed).toHaveLength(1);
    expect(await auditText()).not.toContain('not-my-password');
    // A short new password is refused before anything is checked.
    const short = await call('POST', '/api/v1/company/closing-password/reset', { accountPassword: SIGN_IN, newPassword: 'abc' });
    expect(short.status).toBe(400);
  });

  it('only the owner or a super admin may reset', async () => {
    await setPassword();
    const accountant = await seedUser('accountant');
    await db.update(users).set({ passwordHash: await bcrypt.hash('acct-pass', 4) }).where(eq(users.id, accountant.id));
    const r = await call('POST', '/api/v1/company/closing-password/reset', { accountPassword: 'acct-pass', newPassword: null }, accountant.token);
    expect(r.status).toBe(403);
    expect(['CLOSING_PASSWORD_OWNER_REQUIRED', 'PERMISSION_DENIED']).toContain(r.json.error.code);
    expect((await call('GET', '/api/v1/company/closing-password')).json.closingPasswordSet).toBe(true);

    await expect(closingPasswordService.resetClosingPassword(tenantId, companyId, { accountPassword: 'acct-pass', newPassword: null }, { userId: accountant.id, userRole: 'accountant' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'CLOSING_PASSWORD_OWNER_REQUIRED' });
    await expect(closingPasswordService.resetClosingPassword(tenantId, companyId, { accountPassword: 'acct-pass', newPassword: null }, { userId: accountant.id, userRole: 'accountant', isSuperAdmin: true }))
      .resolves.toEqual({ closingPasswordSet: false });
  });

  it('wrong sign-in passwords are rate limited with the other closing password routes', async () => {
    await giveOwnerSignInPassword();
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', '/api/v1/company/closing-password/reset', { accountPassword: `wrong-${i}`, newPassword: null });
      expect(r.status).toBe(403);
    }
    const limited = await call('POST', '/api/v1/company/closing-password/reset', { accountPassword: SIGN_IN, newPassword: null });
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('CLOSING_PASSWORD_RATE_LIMIT');
  });
});

describe('closing date and password are Admin only (U-229, closing-date-admin-v1)', () => {
  async function company() {
    const [row] = await db.select().from(companies).where(eq(companies.id, companyId));
    return row!;
  }
  async function failedContexts() {
    const rows = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'closing_password_failed')));
    return rows.map((r) => (typeof r.afterData === 'string' ? JSON.parse(r.afterData) : r.afterData as any).context as string).sort();
  }

  for (const role of ['accountant', 'bookkeeper']) {
    it(`a ${role} who knows the password can't move or clear the date; other settings still save`, async () => {
      await setPassword();
      const staff = await seedUser(role);
      const hashBefore = (await company()).closingPasswordHash;
      for (const lockDate of ['2026-09-30', null]) {
        const r = await call('PUT', '/api/v1/company/settings', { lockDate, currency: 'EUR', closingPassword: PASSWORD }, staff.token);
        expect(r.status).toBe(403);
        expect(r.json.error.code).toBe('CLOSING_DATE_ADMIN_ONLY');
      }
      const after = await company();
      expect(after.lockDate).toBe('2026-06-30');
      expect(after.currency).not.toBe('EUR');
      expect(after.closingPasswordHash).toBe(hashBefore);
      // The same user still saves other settings, and an unchanged date.
      expect((await call('PUT', '/api/v1/company/settings', { currency: 'USD' }, staff.token)).status).toBe(200);
      expect((await call('PUT', '/api/v1/company/settings', { lockDate: '2026-06-30', currency: 'USD' }, staff.token)).status).toBe(200);
      // A password sent along with an unchanged date is ignored, wrong or right.
      expect((await call('PUT', '/api/v1/company/settings', { lockDate: '2026-06-30', closingPassword: 'wrong-wrong' }, staff.token)).status).toBe(200);
      expect(await failedContexts()).toEqual(['closing_date_not_admin', 'closing_date_not_admin']);
    });
  }

  it('without a password set, a non-admin still can not change the date', async () => {
    const staff = await seedUser('accountant');
    const r = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30' }, staff.token);
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('CLOSING_DATE_ADMIN_ONLY');
    expect((await company()).lockDate).toBe('2026-06-30');
  });

  it('a non-admin can not change or clear the password, even with the right one, and learns nothing about it', async () => {
    await setPassword();
    const staff = await seedUser('accountant');
    const hashBefore = (await company()).closingPasswordHash;
    for (const body of [
      { currentPassword: PASSWORD, newPassword: 'another-pass' },
      { currentPassword: PASSWORD, newPassword: null },
      { currentPassword: 'wrong-guess', newPassword: null },
    ]) {
      const r = await call('PUT', '/api/v1/company/closing-password', body, staff.token);
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe('CLOSING_DATE_ADMIN_ONLY');
    }
    expect((await company()).closingPasswordHash).toBe(hashBefore);
    expect(await failedContexts()).toEqual(['change_password_not_admin', 'change_password_not_admin', 'change_password_not_admin']);
    expect(await auditText()).not.toContain('wrong-guess');
  });

  it('server mode: staff with company settings rights move the date and change the password with the current one', async () => {
    await setPassword();
    const staff = await seedUser('accountant');
    await inServerMode(async () => {
      // The password is still needed (423-free route: 403 without or with a wrong one).
      const none = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30' }, staff.token);
      expect(none.status).toBe(403);
      expect(none.json.error.code).toBe('CLOSING_PASSWORD_REQUIRED');
      const wrong = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30', closingPassword: 'wrong-wrong' }, staff.token);
      expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
      const moved = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30', closingPassword: PASSWORD }, staff.token);
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
      expect(moved.json.settings.lockDate).toBe('2026-09-30');
      const changed = await call('PUT', '/api/v1/company/closing-password', { currentPassword: PASSWORD, newPassword: 'another-pass' }, staff.token);
      expect(changed.status, JSON.stringify(changed.json)).toBe(200);
      expect(changed.json).toEqual({ closingPasswordSet: true });
    });
    expect(await failedContexts()).toEqual(['closing_date']);
  });

  it('server mode: a bookkeeper\'s first password and an AI connection stay refused', async () => {
    const staff = await seedUser('accountant');
    // closing-password-editors-v1: in server mode the first password follows
    // the closing-date rule, so an accountant may set it and a bookkeeper may
    // not (closing-password.editors.routes.test.ts covers every role).
    const bookkeeper = await seedUser('bookkeeper');
    await inServerMode(async () => {
      const first = await call('PUT', '/api/v1/company/closing-password', { newPassword: 'a-first-password' }, bookkeeper.token);
      expect(first.status).toBe(403);
      expect(first.json.error.code).toBe('CLOSING_PASSWORD_OWNER_REQUIRED');
      // With no password set, staff move the date (the rule before U-229).
      const moved = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30' }, staff.token);
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
      expect(closingPasswordService.isClosingDateAdmin({ userRole: 'accountant', principalKind: 'agent' })).toBe(false);
      expect(closingPasswordService.isClosingDateAdmin(undefined)).toBe(false);
      // A read-only user has no company settings update: refused by the route's permission, not by this rule.
      const ro = await seedUser('readonly');
      const refused = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-10-31' }, ro.token);
      expect(refused.status).toBe(403);
      expect((await call('PUT', '/api/v1/company/closing-password', { newPassword: 'another-first-pw' }, ro.token)).status).toBe(403);
    });
  });

  it('the owner moves the date and changes the password (200); a super admin too', async () => {
    await setPassword();
    const moved = await call('PUT', '/api/v1/company/settings', { lockDate: '2026-09-30', closingPassword: PASSWORD });
    expect(moved.status).toBe(200);
    expect(moved.json.settings.lockDate).toBe('2026-09-30');
    const changed = await call('PUT', '/api/v1/company/closing-password', { currentPassword: PASSWORD, newPassword: 'another-pass' });
    expect(changed.json).toEqual({ closingPasswordSet: true });
    await expect(closingPasswordService.setClosingPassword(tenantId, companyId,
      { currentPassword: 'another-pass', newPassword: null }, { userRole: 'accountant', isSuperAdmin: true }))
      .resolves.toEqual({ closingPasswordSet: false });
    expect(await failedContexts()).toEqual([]);
  });

  it('the service refuses a date change without an actor', async () => {
    await expect(db.transaction((tx) => closingPasswordService.authorizeLockDateChange(tx, tenantId, companyId, undefined, {})))
      .rejects.toMatchObject({ statusCode: 403, code: 'CLOSING_DATE_ADMIN_ONLY' });
  });

  it('a non-admin still posts into the closed period with the password, and refusals are no rate-limit strike', async () => {
    await setPassword();
    const staff = await seedUser('accountant');
    for (let i = 0; i < 11; i++) {
      expect((await call('PUT', '/api/v1/company/closing-password', { currentPassword: PASSWORD, newPassword: null }, staff.token)).status).toBe(403);
    }
    const ok = await call('POST', '/api/v1/transactions', deposit('2026-05-01', '100.00', { closingPassword: PASSWORD }), staff.token);
    expect(ok.status).toBe(201);
    expect((await overrideRows())[0]!.userId).toBe(staff.id);
  });
});
