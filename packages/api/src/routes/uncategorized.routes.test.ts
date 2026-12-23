// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice -> Uncategorized router: the guard stack and the two ledger
// actions. The guard stack matters more than usual here because every write
// on this page posts to or moves money in the general ledger, so it carries
// requireResource('banking') on top of the usual practice flag gate.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, companies, accounts, bankConnections, bankFeedItems,
  transactions, journalLines, auditLog as auditLogTable, tenantFeatureFlags,
  portalContacts, portalContactCompanies, reminderSends, reminderSuppressions,
  clientCategorySuggestions, contacts,
} from '../db/schema/index.js';
import { uncategorizedRouter } from './uncategorized.routes.js';

// A mail server is "set up" for this file (SMTP_HOST plus a fake transport):
// with none, the email is not sent and the outcome is 'email_not_configured'
// instead of 'sent' (training pass 0.9.247).
vi.mock('../utils/mail-transport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mail-transport.js')>();
  return { ...actual, createMailTransport: () => ({ sendMail: async () => ({}) }) };
});
process.env['SMTP_HOST'] = process.env['SMTP_HOST'] || 'smtp.test.example';
import { errorHandler } from '../middleware/error-handler.js';
import * as ledger from '../services/ledger.service.js';
import { getSuspenseAccountId } from '../services/system-accounts.service.js';
import { runWithLockContext } from '../services/lock-context.js';

let server: Server | null = null;
let port = 0;
let tenantId = '';
let flagOffTenantId = '';
let companyId = '';
let bankGlAccountId = '';
let expenseAccountId = '';
let bankConnectionId = '';
let ownerToken = '';
let readonlyToken = '';
let clientToken = '';
let flagOffToken = '';

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/practice/uncategorized', uncategorizedRouter);
  app.use(errorHandler);
  return new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
}

function request(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null }); }
        catch { resolve({ status: res.statusCode ?? 0, json: raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function seedTenant(flagOn: boolean): Promise<string> {
  const [t] = await db.insert(tenants).values({
    name: 'Uncat Test',
    slug: 'uncat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
  }).returning();
  await db.insert(tenantFeatureFlags).values({
    tenantId: t!.id, flagKey: 'UNCATEGORIZED_REVIEW_V1', enabled: flagOn,
  });
  return t!.id;
}

async function seedUser(tId: string, role: string, userType: 'staff' | 'client' = 'staff') {
  const [u] = await db.insert(users).values({
    tenantId: tId,
    email: `${role}-${userType}-${Date.now()}-${Math.random()}@example.com`,
    passwordHash: await bcrypt.hash('secret-123-456', 12),
    role, displayName: role, userType,
  }).returning();
  const token = jwt.sign(
    { userId: u!.id, tenantId: tId, role, isSuperAdmin: false, userType },
    process.env['JWT_SECRET']!, { expiresIn: '5m' },
  );
  return { id: u!.id, token };
}

async function seedPendingFeedItem(amount = '42.5000'): Promise<string> {
  const [item] = await db.insert(bankFeedItems).values({
    tenantId, bankConnectionId, companyId,
    feedDate: new Date().toISOString().slice(0, 10),
    description: 'Mystery Vendor Co', amount, status: 'pending',
  }).returning();
  return item!.id;
}

async function cleanDb() {
  for (const id of [tenantId, flagOffTenantId].filter(Boolean)) {
    await db.delete(auditLogTable).where(eq(auditLogTable.tenantId, id));
    await db.delete(portalContacts).where(eq(portalContacts.tenantId, id));
    await db.delete(journalLines).where(eq(journalLines.tenantId, id));
    await db.delete(transactions).where(eq(transactions.tenantId, id));
    await db.delete(bankFeedItems).where(eq(bankFeedItems.tenantId, id));
    await db.delete(bankConnections).where(eq(bankConnections.tenantId, id));
    await db.delete(accounts).where(eq(accounts.tenantId, id));
    await db.delete(companies).where(eq(companies.tenantId, id));
    await db.delete(tenantFeatureFlags).where(eq(tenantFeatureFlags.tenantId, id));
    await db.delete(users).where(eq(users.tenantId, id));
    await db.delete(tenants).where(eq(tenants.id, id));
  }
  tenantId = ''; flagOffTenantId = '';
}

beforeEach(async () => {
  await cleanDb();
  tenantId = await seedTenant(true);
  const [co] = await db.insert(companies).values({ tenantId, businessName: 'Uncat Co' }).returning();
  companyId = co!.id;

  const [bank] = await db.insert(accounts).values({
    tenantId, companyId, name: 'Checking', accountType: 'asset',
    detailType: 'bank', accountNumber: '10999',
  }).returning();
  bankGlAccountId = bank!.id;
  const [exp] = await db.insert(accounts).values({
    tenantId, companyId, name: 'Office Supplies', accountType: 'expense', accountNumber: '61010',
  }).returning();
  expenseAccountId = exp!.id;

  const [conn] = await db.insert(bankConnections).values({
    tenantId, accountId: bankGlAccountId, institutionName: 'Test Bank',
  }).returning();
  bankConnectionId = conn!.id;

  ownerToken = (await seedUser(tenantId, 'owner')).token;
  readonlyToken = (await seedUser(tenantId, 'readonly')).token;
  clientToken = (await seedUser(tenantId, 'owner', 'client')).token;

  flagOffTenantId = await seedTenant(false);
  flagOffToken = (await seedUser(flagOffTenantId, 'owner')).token;

  await startApp();
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  await cleanDb();
});

describe('uncategorized router — access', () => {
  it('401s without a token', async () => {
    expect((await request('GET', '/api/v1/practice/uncategorized/summary')).status).toBe(401);
  });

  it('404s when the feature flag is off, rather than leaking that the page exists', async () => {
    const res = await request('GET', '/api/v1/practice/uncategorized/summary', undefined, flagOffToken);
    expect(res.status).toBe(404);
  });

  it('404s for a client user', async () => {
    const res = await request('GET', '/api/v1/practice/uncategorized/summary', undefined, clientToken);
    expect(res.status).toBe(404);
  });

  // requirePracticeAccess denies readonly the whole Practice surface, not
  // just its writes — the same policy that hides Practice from the sidebar
  // for that role. Asserted on a read so a future "let readonly look"
  // change has to come here and be deliberate.
  it('403s a readonly user on reads as well as writes', async () => {
    const feedItemId = await seedPendingFeedItem();
    const read = await request('GET', '/api/v1/practice/uncategorized/summary', undefined, readonlyToken);
    expect(read.status).toBe(403);

    const write = await request(
      'POST', '/api/v1/practice/uncategorized/post-to-suspense', { feedItemIds: [feedItemId] }, readonlyToken,
    );
    expect(write.status).toBe(403);
  });

  it('rejects a malformed body', async () => {
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/post-to-suspense', { feedItemIds: [] }, ownerToken,
    );
    expect(res.status).toBe(400);
  });
});

describe('uncategorized router — posting to and clearing suspense', () => {
  it('reports an empty summary before anything is uncategorized', async () => {
    const res = await request('GET', '/api/v1/practice/uncategorized/summary', undefined, ownerToken);
    expect(res.status).toBe(200);
    // Reading the page must not create the suspense account.
    expect(res.json.suspenseAccountId).toBeNull();
    expect(res.json.unpostedCount).toBe(0);
  });

  it('posts a pending feed row to suspense, then clears it to a real category', async () => {
    const feedItemId = await seedPendingFeedItem('42.5000');

    const summaryBefore = await request('GET', '/api/v1/practice/uncategorized/summary', undefined, ownerToken);
    expect(summaryBefore.json.unpostedCount).toBe(1);

    const posted = await request(
      'POST', '/api/v1/practice/uncategorized/post-to-suspense', { feedItemIds: [feedItemId] }, ownerToken,
    );
    expect(posted.status).toBe(200);
    expect(posted.json.posted).toBe(1);
    expect(posted.json.skipped).toEqual([]);

    // Tab 1 emptied, tab 2 filled.
    const mid = await request('GET', '/api/v1/practice/uncategorized/summary', undefined, ownerToken);
    expect(mid.json.unpostedCount).toBe(0);
    expect(mid.json.transactionCount).toBe(1);
    expect(parseFloat(mid.json.balance)).toBe(42.5);

    const listed = await request('GET', '/api/v1/practice/uncategorized/in-suspense', undefined, ownerToken);
    expect(listed.status).toBe(200);
    expect(listed.json.total).toBe(1);
    const txnId = listed.json.rows[0].transactionId;

    const cleared = await request(
      'POST', '/api/v1/practice/uncategorized/clear',
      { transactionIds: [txnId], accountId: expenseAccountId }, ownerToken,
    );
    expect(cleared.status).toBe(200);
    expect(cleared.json.updated).toBe(1);

    const after = await request('GET', '/api/v1/practice/uncategorized/summary', undefined, ownerToken);
    expect(parseFloat(after.json.balance)).toBe(0);
    expect(after.json.transactionCount).toBe(0);
    expect((await ledger.validateBalance(tenantId)).valid).toBe(true);
  });

  it('reports a row that was already handled instead of silently dropping it', async () => {
    const feedItemId = await seedPendingFeedItem();
    await db.update(bankFeedItems).set({ status: 'excluded' })
      .where(and(eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.id, feedItemId)));

    const res = await request(
      'POST', '/api/v1/practice/uncategorized/post-to-suspense', { feedItemIds: [feedItemId] }, ownerToken,
    );
    expect(res.status).toBe(200);
    expect(res.json.posted).toBe(0);
    expect(res.json.skipped).toEqual([{ id: feedItemId, reason: 'already_excluded' }]);
  });

  it('refuses to clear into a system account', async () => {
    const suspenseId = await getSuspenseAccountId(tenantId, companyId);
    const txn = await ledger.postTransaction(tenantId, {
      txnType: 'expense', txnDate: '2026-05-01',
      lines: [
        { accountId: suspenseId, debit: '10.00', credit: '0' },
        { accountId: bankGlAccountId, debit: '0', credit: '10.00' },
      ],
    }, undefined, companyId);

    const res = await request(
      'POST', '/api/v1/practice/uncategorized/clear',
      { transactionIds: [txn.id], accountId: suspenseId }, ownerToken,
    );
    expect(res.status).toBe(400);
  });

  it('does not reach another tenant\'s rows', async () => {
    const feedItemId = await seedPendingFeedItem();
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/post-to-suspense', { feedItemIds: [feedItemId] }, flagOffToken,
    );
    // The flag gate fires first for this tenant, which is itself the answer:
    // no cross-tenant write is reachable from here.
    expect(res.status).toBe(404);
  });
});

// Owner decision 2026-12-22 (third Q&A): Practice > Uncategorized offers the
// closing date password prompt, so this route takes the same closed-period
// answer as POST /banking/feed/bulk-post-to-suspense. It took none before:
// a closed-period line could not be posted from this screen at all.
describe('uncategorized router — post to suspense in a closed period', () => {
  const PASSWORD = 'uncat-closing-pass-1';
  const URL = '/api/v1/practice/uncategorized/post-to-suspense';

  async function closedLine(withPassword: boolean): Promise<string> {
    await db.update(companies).set({
      lockDate: '2026-01-31',
      closingPasswordHash: withPassword ? await bcrypt.hash(PASSWORD, 4) : null,
    }).where(eq(companies.id, companyId));
    const [item] = await db.insert(bankFeedItems).values({
      tenantId, bankConnectionId, companyId, feedDate: '2026-01-10',
      description: 'Closed Month Vendor', amount: '19.0000', status: 'pending',
    }).returning();
    return item!.id;
  }
  const statusOf = async (id: string) =>
    (await db.query.bankFeedItems.findFirst({ where: eq(bankFeedItems.id, id) }))?.status;

  it('reports the closed line with what would open it; a wrong password posts nothing; the right one posts', async () => {
    const id = await closedLine(true);
    const first = await request('POST', URL, { feedItemIds: [id] }, ownerToken);
    expect(first.status).toBe(200);
    expect(first.json.posted).toBe(0);
    expect(first.json.failures).toEqual([expect.objectContaining({
      id, code: 'TB_PERIOD_LOCKED',
      details: { lockDate: '2026-01-31', canOverride: false, closingPasswordRequired: true },
    })]);

    const wrong = await request('POST', URL, { feedItemIds: [id], closingPassword: 'wrong-wrong-wrong' }, ownerToken);
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
    expect(await statusOf(id)).toBe('pending');

    const ok = await request('POST', URL, { feedItemIds: [id], closingPassword: PASSWORD }, ownerToken);
    expect(ok.status).toBe(200);
    expect(ok.json.posted).toBe(1);
    expect(ok.json.failures).toEqual([]);
    expect(await statusOf(id)).not.toBe('pending');

    const audit = await db.select().from(auditLogTable).where(eq(auditLogTable.tenantId, tenantId));
    expect(audit.some((a) => a.entityType === 'closing_date_override')).toBe(true);
    expect(audit.some((a) => a.entityType === 'closing_password_failed')).toBe(true);
    // The password itself is never written anywhere.
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    expect(JSON.stringify(audit)).not.toContain('wrong-wrong-wrong');
  });

  it('with no password set: staff confirm with overrideConfirmed, and a password is refused', async () => {
    const id = await closedLine(false);
    const first = await request('POST', URL, { feedItemIds: [id] }, ownerToken);
    expect(first.json.failures[0]).toMatchObject({
      code: 'TB_PERIOD_LOCKED', details: { canOverride: true, closingPasswordRequired: false },
    });
    const withPassword = await request('POST', URL, { feedItemIds: [id], closingPassword: PASSWORD }, ownerToken);
    expect(withPassword.status).toBe(403);
    expect(await statusOf(id)).toBe('pending');
    const ok = await request('POST', URL, { feedItemIds: [id], overrideConfirmed: true }, ownerToken);
    expect([ok.status, ok.json.posted]).toEqual([200, 1]);
  });

  it('the answer does not get past the guards: read-only is still refused', async () => {
    const id = await closedLine(true);
    const res = await request('POST', URL, { feedItemIds: [id], closingPassword: PASSWORD }, readonlyToken);
    expect(res.status).toBe(403);
    expect(await statusOf(id)).toBe('pending');
  });
});

// Owner decision 2026-12-22 (fourth Q&A): "In suspense" > Clear and "Client
// suggested" > Approve get the closing date password prompt too. Before, a
// transaction in the closed period was only skipped (`locked`) and nothing
// the request carried could open it (suspense-closed-period-v1).
describe('uncategorized router — clear and approve in a closed period', () => {
  const PASSWORD = 'uncat-closing-pass-2';
  const CLEAR = '/api/v1/practice/uncategorized/clear';
  const APPROVE = '/api/v1/practice/uncategorized/suggestions/approve';
  const LOCKED = { lockDate: '2026-01-31', canOverride: false, closingPasswordRequired: true };

  afterEach(async () => {
    if (tenantId) await db.delete(clientCategorySuggestions).where(eq(clientCategorySuggestions.tenantId, tenantId));
  });

  /** An amount in suspense dated in January, then the books closed through January. */
  async function closedSuspenseTxn(withPassword: boolean, amount = '10.00'): Promise<string> {
    const suspenseId = await getSuspenseAccountId(tenantId, companyId);
    const txn = await ledger.postTransaction(tenantId, {
      txnType: 'expense', txnDate: '2026-01-10',
      lines: [
        { accountId: suspenseId, debit: amount, credit: '0' },
        { accountId: bankGlAccountId, debit: '0', credit: amount },
      ],
    }, undefined, companyId);
    await close(withPassword);
    return txn.id;
  }
  async function close(withPassword: boolean) {
    await db.update(companies).set({
      lockDate: '2026-01-31',
      closingPasswordHash: withPassword ? await bcrypt.hash(PASSWORD, 4) : null,
    }).where(eq(companies.id, companyId));
  }
  const onSuspense = async (txnId: string) => {
    const suspenseId = await getSuspenseAccountId(tenantId, companyId);
    const rows = await db.select({ id: journalLines.id }).from(journalLines)
      .where(and(eq(journalLines.transactionId, txnId), eq(journalLines.accountId, suspenseId)));
    return rows.length > 0;
  };
  const auditOf = () => db.select().from(auditLogTable).where(eq(auditLogTable.tenantId, tenantId));

  it('clear: nothing moved answers 422 with what would open it; wrong password 403; the right one moves it', async () => {
    const txnId = await closedSuspenseTxn(true);
    const first = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId }, ownerToken);
    expect(first.status).toBe(422);
    expect(first.json.error.code).toBe('SUSPENSE_CLEAR_SKIPPED');
    expect(first.json.error.details.skipped).toEqual([{ id: txnId, reason: 'locked', code: 'TB_PERIOD_LOCKED', details: LOCKED }]);
    expect(await onSuspense(txnId)).toBe(true);

    const wrong = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId, closingPassword: 'wrong-wrong-wrong' }, ownerToken);
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
    expect(await onSuspense(txnId)).toBe(true);

    const ok = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId, closingPassword: PASSWORD }, ownerToken);
    expect(ok.status).toBe(200);
    expect(ok.json.updated).toBe(1);
    expect(ok.json.skipped).toEqual([]);
    expect(await onSuspense(txnId)).toBe(false);
    expect((await ledger.validateBalance(tenantId)).valid).toBe(true);

    const audit = await auditOf();
    const override = audit.find((a) => a.entityType === 'closing_date_override');
    expect(override?.entityId).toBe(txnId);
    expect(audit.some((a) => a.entityType === 'closing_password_failed')).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    expect(JSON.stringify(audit)).not.toContain('wrong-wrong-wrong');
  });

  it('clear: an open line moves and the closed one comes back in skipped with its details', async () => {
    const closedId = await closedSuspenseTxn(true);
    const suspenseId = await getSuspenseAccountId(tenantId, companyId);
    const open = await ledger.postTransaction(tenantId, {
      txnType: 'expense', txnDate: '2026-03-05',
      lines: [
        { accountId: suspenseId, debit: '7.00', credit: '0' },
        { accountId: bankGlAccountId, debit: '0', credit: '7.00' },
      ],
    }, undefined, companyId);
    const res = await request('POST', CLEAR, { transactionIds: [closedId, open.id], accountId: expenseAccountId }, ownerToken);
    expect(res.status).toBe(200);
    expect(res.json.updated).toBe(1);
    expect(res.json.skipped).toEqual([{ id: closedId, reason: 'locked', code: 'TB_PERIOD_LOCKED', details: LOCKED }]);
    expect(await onSuspense(closedId)).toBe(true);
    expect(await onSuspense(open.id)).toBe(false);
  });

  it('clear with no password set: staff confirm with overrideConfirmed, and a password is refused', async () => {
    const txnId = await closedSuspenseTxn(false);
    const first = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId }, ownerToken);
    expect(first.json.error.details.skipped[0]).toMatchObject({
      code: 'TB_PERIOD_LOCKED', details: { canOverride: true, closingPasswordRequired: false },
    });
    const withPassword = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId, closingPassword: PASSWORD }, ownerToken);
    expect(withPassword.status).toBe(403);
    expect(await onSuspense(txnId)).toBe(true);
    const ok = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId, overrideConfirmed: true }, ownerToken);
    expect([ok.status, ok.json.updated]).toEqual([200, 1]);
    const override = (await auditOf()).find((a) => a.entityType === 'closing_date_override');
    expect(JSON.stringify(override?.afterData)).toContain('confirmed');
  });

  it('clear: with a password set, overrideConfirmed alone opens nothing; read-only is refused with the right password', async () => {
    const txnId = await closedSuspenseTxn(true);
    const confirmed = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId, overrideConfirmed: true }, ownerToken);
    expect(confirmed.status).toBe(422);
    const readonly = await request('POST', CLEAR, { transactionIds: [txnId], accountId: expenseAccountId, closingPassword: PASSWORD }, readonlyToken);
    expect(readonly.status).toBe(403);
    expect(await onSuspense(txnId)).toBe(true);
  });

  it('the bulk edit of the transaction list is unchanged: a closed line is skipped whatever the request carries', async () => {
    const txnId = await closedSuspenseTxn(false);
    const suspenseId = await getSuspenseAccountId(tenantId, companyId);
    // The same context a staff request with overrideConfirmed gets.
    const res = await runWithLockContext({ userType: 'staff', overrideConfirmed: true }, () =>
      ledger.bulkUpdateTransactions(tenantId, { txnIds: [txnId], moveFromAccountId: suspenseId, moveToAccountId: expenseAccountId }, undefined, companyId));
    expect(res).toEqual({ updated: 0, skipped: [{ id: txnId, reason: 'locked' }] });
    expect(await onSuspense(txnId)).toBe(true);
  });

  // suspense-payee-closed-period-v1 (owner decision 2026-12-23): Set payee on
  // an amount in suspense takes the same closed-period answer as the clear.
  describe('set payee', () => {
    const SET_PAYEE = '/api/v1/practice/uncategorized/set-payee';
    let contactId = '';

    beforeEach(async () => {
      const [c] = await db.insert(contacts).values({ tenantId, companyId, contactType: 'vendor', displayName: 'Closed Month Vendor' }).returning();
      contactId = c!.id;
    });
    afterEach(async () => {
      if (tenantId) await db.delete(contacts).where(eq(contacts.tenantId, tenantId));
    });
    const payeeOf = async (txnId: string) =>
      (await db.select({ contactId: transactions.contactId }).from(transactions).where(eq(transactions.id, txnId)))[0]?.contactId ?? null;

    it('an open entry: the payee is set with no question, and null clears it', async () => {
      const suspenseId = await getSuspenseAccountId(tenantId, companyId);
      const open = await ledger.postTransaction(tenantId, {
        txnType: 'expense', txnDate: '2026-03-05',
        lines: [{ accountId: suspenseId, debit: '7.00', credit: '0' }, { accountId: bankGlAccountId, debit: '0', credit: '7.00' }],
      }, undefined, companyId);
      const set = await request('POST', SET_PAYEE, { transactionIds: [open.id], contactId }, ownerToken);
      expect(set.status).toBe(200);
      expect(set.json).toEqual({ updated: 1, skipped: [] });
      expect(await payeeOf(open.id)).toBe(contactId);
      const cleared = await request('POST', SET_PAYEE, { transactionIds: [open.id], contactId: null }, ownerToken);
      expect([cleared.status, cleared.json.updated]).toEqual([200, 1]);
      expect(await payeeOf(open.id)).toBeNull();
      expect(await onSuspense(open.id)).toBe(true);
    });

    it('a closed entry comes back with what would open it; wrong password 403; the right one sets the payee, audited', async () => {
      const txnId = await closedSuspenseTxn(true);
      const first = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId }, ownerToken);
      expect(first.status).toBe(200);
      expect(first.json).toEqual({ updated: 0, skipped: [{ id: txnId, reason: 'locked', code: 'TB_PERIOD_LOCKED', details: LOCKED }] });
      expect(await payeeOf(txnId)).toBeNull();

      const wrong = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId, closingPassword: 'wrong-wrong-wrong' }, ownerToken);
      expect(wrong.status).toBe(403);
      expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
      expect(await payeeOf(txnId)).toBeNull();

      // With a password set, a confirmation alone opens nothing.
      const confirmed = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId, overrideConfirmed: true }, ownerToken);
      expect(confirmed.json.updated).toBe(0);
      expect(await payeeOf(txnId)).toBeNull();

      const ok = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId, closingPassword: PASSWORD }, ownerToken);
      expect(ok.status).toBe(200);
      expect(ok.json).toEqual({ updated: 1, skipped: [] });
      expect(await payeeOf(txnId)).toBe(contactId);
      expect(await onSuspense(txnId)).toBe(true);

      const audit = await auditOf();
      expect(audit.find((a) => a.entityType === 'closing_date_override')?.entityId).toBe(txnId);
      expect(audit.some((a) => a.entityType === 'closing_password_failed')).toBe(true);
      expect(audit.some((a) => a.entityType === 'suspense_set_payee')).toBe(true);
      expect(JSON.stringify(audit)).not.toContain(PASSWORD);
      expect(JSON.stringify(audit)).not.toContain('wrong-wrong-wrong');
    });

    it('with no password set: staff confirm with overrideConfirmed, and a password is refused', async () => {
      const txnId = await closedSuspenseTxn(false);
      const first = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId }, ownerToken);
      expect(first.json.skipped[0]).toMatchObject({ code: 'TB_PERIOD_LOCKED', details: { canOverride: true, closingPasswordRequired: false } });
      const withPassword = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId, closingPassword: PASSWORD }, ownerToken);
      expect(withPassword.status).toBe(403);
      expect(await payeeOf(txnId)).toBeNull();
      const ok = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId, overrideConfirmed: true }, ownerToken);
      expect([ok.status, ok.json.updated]).toEqual([200, 1]);
      expect(await payeeOf(txnId)).toBe(contactId);
    });

    it('the answer opens only entries that are in suspense: any other closed entry is skipped untouched', async () => {
      const inSuspense = await closedSuspenseTxn(true);
      const other = await ledger.postTransaction(tenantId, {
        txnType: 'expense', txnDate: '2026-03-05',
        lines: [{ accountId: expenseAccountId, debit: '5.00', credit: '0' }, { accountId: bankGlAccountId, debit: '0', credit: '5.00' }],
      }, undefined, companyId);
      await db.update(transactions).set({ txnDate: '2026-01-12' }).where(eq(transactions.id, other.id));
      const res = await request('POST', SET_PAYEE, { transactionIds: [other.id, inSuspense], contactId, closingPassword: PASSWORD }, ownerToken);
      expect(res.status).toBe(200);
      expect(res.json.updated).toBe(1);
      expect(res.json.skipped).toEqual([{ id: other.id, reason: 'not_in_suspense' }]);
      expect(await payeeOf(other.id)).toBeNull();
      expect(await payeeOf(inSuspense)).toBe(contactId);
      const alone = await request('POST', SET_PAYEE, { transactionIds: [other.id], contactId, closingPassword: PASSWORD }, ownerToken);
      expect(alone.json).toEqual({ updated: 0, skipped: [{ id: other.id, reason: 'not_in_suspense' }] });
    });

    it('the guards stay: read-only and a client user are refused with the right password; another tenant\'s contact is refused', async () => {
      const txnId = await closedSuspenseTxn(true);
      const readonly = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId, closingPassword: PASSWORD }, readonlyToken);
      expect(readonly.status).toBe(403);
      const client = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId, closingPassword: PASSWORD }, clientToken);
      expect(client.status).toBe(404);
      const [foreign] = await db.insert(contacts).values({ tenantId: flagOffTenantId, contactType: 'vendor', displayName: 'Not Ours' }).returning();
      const bad = await request('POST', SET_PAYEE, { transactionIds: [txnId], contactId: foreign!.id, closingPassword: PASSWORD }, ownerToken);
      expect(bad.status).toBe(400);
      await db.delete(contacts).where(eq(contacts.id, foreign!.id));
      expect(await payeeOf(txnId)).toBeNull();
      const malformed = await request('POST', SET_PAYEE, { transactionIds: [], contactId }, ownerToken);
      expect(malformed.status).toBe(400);
    });

    it('the payee edit of the transaction list is unchanged: a closed entry is skipped whatever the request carries', async () => {
      const txnId = await closedSuspenseTxn(false);
      const res = await runWithLockContext({ userType: 'staff', overrideConfirmed: true }, () =>
        ledger.bulkUpdateTransactions(tenantId, { txnIds: [txnId], setPayeeContactId: contactId }, undefined, companyId));
      expect(res).toEqual({ updated: 0, skipped: [{ id: txnId, reason: 'locked' }] });
      expect(await payeeOf(txnId)).toBeNull();
    });
  });

  async function suggestionFor(target: { feedItemId?: string; transactionId?: string }, amount: string): Promise<string> {
    const submitter = await seedUser(tenantId, 'bookkeeper');
    const [row] = await db.insert(clientCategorySuggestions).values({
      tenantId, companyId,
      targetKind: target.feedItemId ? 'bank_feed_item' : 'transaction',
      bankFeedItemId: target.feedItemId ?? null,
      transactionId: target.transactionId ?? null,
      suggestedAccountId: expenseAccountId, suggestedLabel: 'Office Supplies',
      status: 'pending', submittedByUserId: submitter.id,
      snapshotAmount: amount, snapshotDate: '2026-01-10', snapshotDescription: 'Closed Month Vendor',
    }).returning();
    return row!.id;
  }
  const suggestionStatus = async (id: string) =>
    (await db.select().from(clientCategorySuggestions).where(eq(clientCategorySuggestions.id, id)))[0]?.status;

  it('approve (amount in suspense): refused with the details, stays pending; the password approves it', async () => {
    const txnId = await closedSuspenseTxn(true, '10.00');
    const sid = await suggestionFor({ transactionId: txnId }, '10.0000');
    const first = await request('POST', APPROVE, { ids: [sid] }, ownerToken);
    expect(first.status).toBe(200);
    expect(first.json.approved).toEqual([]);
    expect(first.json.failed).toEqual([expect.objectContaining({ id: sid, code: 'TB_PERIOD_LOCKED', details: LOCKED })]);
    expect(await suggestionStatus(sid)).toBe('pending');

    const wrong = await request('POST', APPROVE, { ids: [sid], closingPassword: 'wrong-wrong-wrong' }, ownerToken);
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.code).toBe('CLOSING_PASSWORD_INVALID');
    expect(await suggestionStatus(sid)).toBe('pending');

    const ok = await request('POST', APPROVE, { ids: [sid], closingPassword: PASSWORD }, ownerToken);
    expect(ok.status).toBe(200);
    expect(ok.json.approved).toEqual([sid]);
    expect(await suggestionStatus(sid)).toBe('approved');
    expect(await onSuspense(txnId)).toBe(false);
    expect(JSON.stringify(await auditOf())).not.toContain(PASSWORD);
  });

  it('approve (bank line not posted yet): refused with the details; with no password set staff confirm', async () => {
    await close(false);
    const [item] = await db.insert(bankFeedItems).values({
      tenantId, bankConnectionId, companyId, feedDate: '2026-01-10',
      description: 'Closed Month Vendor', amount: '19.0000', status: 'pending',
    }).returning();
    const sid = await suggestionFor({ feedItemId: item!.id }, '19.0000');
    const first = await request('POST', APPROVE, { ids: [sid] }, ownerToken);
    expect(first.json.failed).toEqual([expect.objectContaining({
      id: sid, code: 'TB_PERIOD_LOCKED', details: { lockDate: '2026-01-31', canOverride: true, closingPasswordRequired: false },
    })]);
    expect(await suggestionStatus(sid)).toBe('pending');
    const withPassword = await request('POST', APPROVE, { ids: [sid], closingPassword: PASSWORD }, ownerToken);
    expect(withPassword.status).toBe(403);
    const ok = await request('POST', APPROVE, { ids: [sid], overrideConfirmed: true }, ownerToken);
    expect(ok.json.approved).toEqual([sid]);
    expect(await suggestionStatus(sid)).toBe('approved');
  });

  it('approve: a failure that is not the closed period carries no code or details', async () => {
    const txnId = await closedSuspenseTxn(true);
    const sid = await suggestionFor({ transactionId: txnId }, '10.0000');
    await db.update(clientCategorySuggestions).set({ suggestedAccountId: null, isPersonal: true }).where(eq(clientCategorySuggestions.id, sid));
    const res = await request('POST', APPROVE, { ids: [sid] }, ownerToken);
    expect(res.json.failed).toEqual([{ id: sid, reason: 'personal_needs_account' }]);
  });
});

// The "Not posted" tab rendered nothing however many rows existed, because the
// route read `result.items` while bankFeedService.list returns { data, total }.
// The cast invented the key it was looking for, so nothing type-checked its
// way to the surface. These assert the shape the web hook actually consumes.
describe('GET /unposted — the shape the Not posted tab reads', () => {
  it('returns the pending rows under `items`, not an empty list', async () => {
    await seedPendingFeedItem('42.5000');
    await seedPendingFeedItem('19.9900');

    const res = await request('GET', '/api/v1/practice/uncategorized/unposted', undefined, ownerToken);
    expect(res.status).toBe(200);
    expect(res.json.total).toBe(2);
    expect(Array.isArray(res.json.items)).toBe(true);
    expect(res.json.items).toHaveLength(2);
    expect(res.json.items.map((i: { amount: string }) => i.amount).sort())
      .toEqual(['19.9900', '42.5000']);
  });

  it('carries an attachmentCount on every row', async () => {
    await seedPendingFeedItem();
    const res = await request('GET', '/api/v1/practice/uncategorized/unposted', undefined, ownerToken);
    // Zero is fine; the point is the field exists, since it is what the
    // paperclip reads for a receipt a client attached from the portal.
    expect(res.json.items[0].attachmentCount).toBe(0);
  });

  it('is empty only when there is genuinely nothing pending', async () => {
    const res = await request('GET', '/api/v1/practice/uncategorized/unposted', undefined, ownerToken);
    expect(res.json.total).toBe(0);
    expect(res.json.items).toEqual([]);
  });
});

// "Ask the client for help" — a notice to the portal contacts who may suggest
// categories for this company. The load-bearing rules: only ticked, active
// contacts are offered or sent to; the tenant's portal flag must be on or the
// client would log in to nothing; and every attempt leaves a reminder_sends
// row so a failed text is evidence rather than silence.
describe('help-request — asking the client to categorize', () => {
  let tickedId = '';
  let untickedId = '';
  let pausedId = '';

  async function seedContact(opts: { ticked: boolean; status?: string; phone?: string | null }) {
    const [c] = await db.insert(portalContacts).values({
      tenantId,
      email: `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
      firstName: opts.ticked ? 'Ticked' : 'Plain',
      lastName: 'Client',
      phone: opts.phone ?? null,
      status: opts.status ?? 'active',
    }).returning();
    await db.insert(portalContactCompanies).values({
      contactId: c!.id, companyId, categorizeAccess: opts.ticked,
    });
    return c!.id;
  }

  beforeEach(async () => {
    await db.insert(tenantFeatureFlags).values({ tenantId, flagKey: 'PORTAL_CATEGORIZE_V1', enabled: true });
    tickedId = await seedContact({ ticked: true, phone: '+15555550100' });
    untickedId = await seedContact({ ticked: false });
    pausedId = await seedContact({ ticked: true, status: 'paused' });
  });

  afterEach(async () => {
    // reminder_sends and the company links cascade from the contact rows.
    if (tenantId) await db.delete(portalContacts).where(eq(portalContacts.tenantId, tenantId));
  });

  it('offers only active contacts with "Can suggest categories" ticked', async () => {
    const res = await request('GET', '/api/v1/practice/uncategorized/help-request/recipients', undefined, ownerToken);
    expect(res.status).toBe(200);
    expect(res.json.portalEnabled).toBe(true);
    expect(res.json.contacts.map((c: { contactId: string }) => c.contactId)).toEqual([tickedId]);
    expect(res.json.contacts[0].lastAskedAt).toBeNull();
    // No provider on the test box, so the screen must say texts are off.
    expect(res.json.smsAvailable).toBe(false);
    expect(typeof res.json.smsUnavailableReason).toBe('string');
  });

  it('reports how many rows the client would find when they log in', async () => {
    const feedItemId = await seedPendingFeedItem('42.5000');
    await request('POST', '/api/v1/practice/uncategorized/post-to-suspense', { feedItemIds: [feedItemId] }, ownerToken);
    const res = await request('GET', '/api/v1/practice/uncategorized/help-request/recipients', undefined, ownerToken);
    expect(res.json.queueCount).toBe(1);
  });

  it('sends an email, records it, and shows it as the last ask', async () => {
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/help-request',
      { contactIds: [tickedId, untickedId, pausedId], channels: ['email'], note: 'Mostly the big checks in August.', confirmEmpty: true },
      ownerToken,
    );
    expect(res.status).toBe(200);
    expect(res.json.results).toHaveLength(1);
    expect(res.json.results[0].contactId).toBe(tickedId);
    expect(res.json.results[0].outcomes).toEqual([{ channel: 'email', outcome: 'sent' }]);
    // The unticked and paused contacts are reported, not silently dropped.
    expect(res.json.notEligible.sort()).toEqual([untickedId, pausedId].sort());

    const sends = await db.select().from(reminderSends).where(eq(reminderSends.contactId, tickedId));
    expect(sends).toHaveLength(1);
    expect(sends[0]!.channel).toBe('email');
    expect(sends[0]!.questionId).toBe(companyId);
    expect(sends[0]!.error).toBeNull();

    const again = await request('GET', '/api/v1/practice/uncategorized/help-request/recipients', undefined, ownerToken);
    expect(again.json.contacts[0].lastAskedAt).not.toBeNull();
  });

  it('reports a text it could not send instead of pretending', async () => {
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/help-request',
      { contactIds: [tickedId], channels: ['sms'], confirmEmpty: true }, ownerToken,
    );
    expect(res.status).toBe(200);
    expect(res.json.results[0].outcomes[0].channel).toBe('sms');
    expect(res.json.results[0].outcomes[0].outcome).toBe('sms_disabled');
  });

  it('honours a STOP opt-out', async () => {
    await db.insert(reminderSuppressions).values({ contactId: tickedId, reason: 'STOP_KEYWORD', channel: null });
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/help-request',
      { contactIds: [tickedId], channels: ['email'], confirmEmpty: true }, ownerToken,
    );
    expect(res.json.results[0].outcomes).toEqual([{ channel: 'email', outcome: 'suppressed' }]);
    const sends = await db.select().from(reminderSends).where(eq(reminderSends.contactId, tickedId));
    expect(sends).toHaveLength(0);
  });

  it('refuses when the client-side flag is off, since they would log in to nothing', async () => {
    await db.update(tenantFeatureFlags).set({ enabled: false })
      .where(and(eq(tenantFeatureFlags.tenantId, tenantId), eq(tenantFeatureFlags.flagKey, 'PORTAL_CATEGORIZE_V1')));
    const view = await request('GET', '/api/v1/practice/uncategorized/help-request/recipients', undefined, ownerToken);
    expect(view.json.portalEnabled).toBe(false);
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/help-request',
      { contactIds: [tickedId], channels: ['email'] }, ownerToken,
    );
    expect(res.status).toBe(409);
    expect(res.json.code ?? res.json.error?.code).toBe('PORTAL_CATEGORIZE_OFF');
  });

  it('refuses an empty portal queue unless staff confirm it', async () => {
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/help-request',
      { contactIds: [tickedId], channels: ['email'] }, ownerToken,
    );
    expect(res.status).toBe(409);
    expect(res.json.error?.code ?? res.json.code).toBe('PORTAL_QUEUE_EMPTY');

    // With a row in suspense the send goes without confirmation.
    const feedItemId = await seedPendingFeedItem('42.5000');
    await request('POST', '/api/v1/practice/uncategorized/post-to-suspense', { feedItemIds: [feedItemId] }, ownerToken);
    const ok = await request(
      'POST', '/api/v1/practice/uncategorized/help-request',
      { contactIds: [tickedId], channels: ['email'] }, ownerToken,
    );
    expect(ok.status).toBe(200);
    expect(ok.json.queueCount).toBe(1);
  });

  it('rejects a request with no channel', async () => {
    const res = await request(
      'POST', '/api/v1/practice/uncategorized/help-request',
      { contactIds: [tickedId], channels: [] }, ownerToken,
    );
    expect(res.status).toBe(400);
  });
});
