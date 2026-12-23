// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// feed-undo-void-v1 (training pass 0.9.247, owner decision 2026-12-22):
// POST /banking/feed/undo with mode: 'void' VOIDS the entry a bank line
// posted (reversing lines, never a hard delete) and returns the line to
// review. Refused for an entry in a completed reconciliation and for a
// closed period. Without `mode` the route deletes exactly as before.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, userTenantAccess, sessions, companies, accounts, auditLog, transactions, journalLines,
  contacts, depositLines, bankConnections, bankFeedItems, bankImportBatches, transactionClassificationState,
  idempotencyKeys, userPermissions, conditionalRules, bankFeedAcceptGroups, bankFeedAcceptGroupItems,
  reconciliations, reconciliationLines, categorizationHistory,
} from '../db/schema/index.js';
import { bankingRouter } from './banking.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';
import * as accountsService from '../services/accounts.service.js';
import * as ledger from '../services/ledger.service.js';
import { liveDepositsForSource } from '../services/deposit-links.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);
const PASSWORD = 'feed-accept-pass-1';
const BASE = '/api/v1/banking/feed';

interface Res { status: number; json: any; headers: http.IncomingHttpHeaders }

function request(method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${c.token}`,
        ...headers,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: any = raw;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* raw */ }
        resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const keyed = (pathname: string, body: unknown, key: string = randomUUID()) =>
  request('POST', pathname, body, { 'Idempotency-Key': key });
const accept = (body: unknown, key?: string) => keyed(`${BASE}/accept`, body, key);
const undo = (body: unknown, key?: string) => keyed(`${BASE}/undo`, body, key);

async function cleanTenant(tid: string) {
  const txnIds = (await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.tenantId, tid))).map((r) => r.id);
  if (txnIds.length) await db.delete(depositLines).where(inArray(depositLines.depositId, txnIds));
  const recs = (await db.select({ id: reconciliations.id }).from(reconciliations).where(eq(reconciliations.tenantId, tid))).map((r) => r.id);
  if (recs.length) await db.delete(reconciliationLines).where(inArray(reconciliationLines.reconciliationId, recs));
  await db.delete(reconciliations).where(eq(reconciliations.tenantId, tid));
  await db.delete(bankFeedAcceptGroupItems).where(eq(bankFeedAcceptGroupItems.tenantId, tid));
  await db.delete(bankFeedAcceptGroups).where(eq(bankFeedAcceptGroups.tenantId, tid));
  await db.delete(categorizationHistory).where(eq(categorizationHistory.tenantId, tid));
  await db.delete(transactionClassificationState).where(eq(transactionClassificationState.tenantId, tid));
  await db.delete(bankFeedItems).where(eq(bankFeedItems.tenantId, tid));
  await db.delete(bankImportBatches).where(eq(bankImportBatches.tenantId, tid));
  await db.delete(conditionalRules).where(eq(conditionalRules.tenantId, tid));
  await db.delete(bankConnections).where(eq(bankConnections.tenantId, tid));
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.tenantId, tid));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tid));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tid));
  await db.delete(transactions).where(eq(transactions.tenantId, tid));
  await db.delete(contacts).where(eq(contacts.tenantId, tid));
  await db.delete(accounts).where(eq(accounts.tenantId, tid));
  await db.delete(companies).where(eq(companies.tenantId, tid));
  const staff = await db.select({ id: users.id }).from(users).where(eq(users.tenantId, tid));
  if (staff.length) await db.delete(sessions).where(inArray(sessions.userId, staff.map((u) => u.id)));
  await db.delete(userPermissions).where(eq(userPermissions.tenantId, tid));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tid));
  await db.delete(users).where(eq(users.tenantId, tid));
  await db.delete(tenants).where(eq(tenants.id, tid));
}

interface Co {
  tenantId: string; userId: string; token: string; companyId: string;
  checking: string; savings: string; clearing: string; ar: string; supplies: string; repairs: string; fees: string;
  customer: string; checkingConn: string; savingsConn: string;
}
let c: Co;

async function bySystemTag(tenantId: string, tag: string) {
  const a = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.systemTag, tag)) });
  if (!a) throw new Error(`missing ${tag}`);
  return a.id;
}

async function makeCompany(): Promise<Co> {
  const reg = await authService.register({
    email: `accept-${suffix()}@example.com`, password: 'password123', displayName: 'Owner', companyName: 'Accept Co',
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  const checking = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) }))!.id;
  const savings = (await accountsService.create(tenantId, { name: 'ZZ Savings', accountType: 'asset', detailType: 'bank', accountNumber: '1091' })).id;
  const supplies = (await accountsService.create(tenantId, { name: 'ZZ Supplies', accountType: 'expense', accountNumber: '6091' })).id;
  const repairs = (await accountsService.create(tenantId, { name: 'ZZ Repairs', accountType: 'expense', accountNumber: '6092' })).id;
  const fees = (await accountsService.create(tenantId, { name: 'ZZ Processing Fees', accountType: 'expense', accountNumber: '6093' })).id;
  const [customer] = await db.insert(contacts).values({ tenantId, contactType: 'customer', displayName: 'Rivera Remodel' }).returning();
  const conn = async (accountId: string) =>
    (await db.insert(bankConnections).values({ tenantId, companyId: company!.id, accountId, provider: 'manual' }).returning())[0]!.id;
  return {
    tenantId, userId: reg.user.id, token: reg.tokens.accessToken, companyId: company!.id,
    checking, savings, supplies, repairs, fees, customer: customer!.id,
    clearing: await bySystemTag(tenantId, 'payments_clearing'),
    ar: await bySystemTag(tenantId, 'accounts_receivable'),
    checkingConn: await conn(checking), savingsConn: await conn(savings),
  };
}

let seq = 0;
/** A waiting feed row; by default a money-out line with a staged suggestion and a unique amount (no match signals). */
async function feed(amount: string, extra: Partial<typeof bankFeedItems.$inferInsert> = {}) {
  seq++;
  const [row] = await db.insert(bankFeedItems).values({
    tenantId: c.tenantId, companyId: c.companyId, bankConnectionId: c.checkingConn, feedDate: '2026-08-14', amount,
    description: `ZZQX BLUE BOTTLE COFFEE ${seq}`, originalDescription: `ZZQX BLUE BOTTLE COFFEE ${seq}`, status: 'pending',
    suggestedAccountId: c.supplies, matchType: 'rule', confidenceScore: '1.00', ...extra,
  }).returning();
  return row!.id;
}

const item = async (id: string) => (await db.query.bankFeedItems.findFirst({ where: eq(bankFeedItems.id, id) }))!;
const txn = async (id: string) => (await db.query.transactions.findFirst({ where: eq(transactions.id, id) }))!;
const balanceOf = async (accountId: string) => (await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) }))!.balance;

async function linesOf(txnId: string) {
  const rows = await db.select().from(journalLines)
    .where(and(eq(journalLines.transactionId, txnId), eq(journalLines.isVoidReversal, false)));
  return rows.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit }))
    .sort((a, b) => a.accountId.localeCompare(b.accountId) || a.debit.localeCompare(b.debit));
}

/** A customer payment waiting in Payments Clearing. */
async function payment(amount: string, date = '2026-08-10') {
  const p = await ledger.postTransaction(c.tenantId, {
    txnType: 'customer_payment', txnDate: date, contactId: c.customer, total: amount,
    lines: [{ accountId: c.clearing, debit: amount, credit: '0' }, { accountId: c.ar, debit: '0', credit: amount }],
  }, c.userId, c.companyId);
  return p.id;
}

/** A check written in the books: money out of checking. */
async function check(amount: string, date = '2026-08-12') {
  const t = await ledger.postTransaction(c.tenantId, {
    txnType: 'expense', txnDate: date, total: amount,
    lines: [{ accountId: c.repairs, debit: amount, credit: '0' }, { accountId: c.checking, debit: '0', credit: amount }],
  }, c.userId, c.companyId);
  return t.id;
}

async function closePeriod(lockDate: string) {
  await db.update(companies).set({ lockDate, closingPasswordHash: await bcrypt.hash(PASSWORD, 4) })
    .where(eq(companies.id, c.companyId));
}

beforeEach(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/banking', bankingRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); });
  });
  c = await makeCompany();
});

afterEach(async () => {
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  await new Promise((r) => setTimeout(r, 100));
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});

/** Net of ALL of an entry's lines per account (own lines and void reversals). */
async function netByAccount(txnId: string): Promise<Record<string, string>> {
  const rows = await db.select().from(journalLines).where(eq(journalLines.transactionId, txnId));
  const net: Record<string, number> = {};
  for (const l of rows) net[l.accountId] = (net[l.accountId] ?? 0) + Math.round((Number(l.debit) - Number(l.credit)) * 10000);
  return Object.fromEntries(Object.entries(net).map(([k, v]) => [k, (v / 10000).toFixed(4)]));
}

async function reconcileLine(journalLineId: string) {
  const [rec] = await db.insert(reconciliations).values({
    tenantId: c.tenantId, accountId: c.checking, statementDate: '2026-08-31', statementEndingBalance: '0', beginningBalance: '0',
    status: 'complete',
  } as typeof reconciliations.$inferInsert).returning();
  await db.insert(reconciliationLines).values({ reconciliationId: rec!.id, journalLineId, isCleared: true } as typeof reconciliationLines.$inferInsert);
}

describe('POST /banking/feed/undo mode: void (feed-undo-void-v1)', () => {
  it('voids the posted entry, puts the balances back and returns the line to review', async () => {
    const checkingBefore = await balanceOf(c.checking);
    const suppliesBefore = await balanceOf(c.supplies);
    const a = await feed('45.2500');
    const posted = await accept({ items: [{ id: a }] });
    expect(posted.json.posted).toBe(1);
    const txnId = (await item(a)).matchedTransactionId!;
    expect(await balanceOf(c.checking)).not.toBe(checkingBefore);
    expect(await balanceOf(c.supplies)).not.toBe(suppliesBefore);

    const r = await undo({ feedItemIds: [a], mode: 'void' });
    expect(r.status).toBe(200);
    expect(r.json.failures).toEqual([]);
    expect(r.json.reopenedDrafts).toEqual([]);
    expect(r.json.undone).toEqual([expect.objectContaining({ id: a, kind: 'post', transactionId: txnId, entry: 'voided' })]);

    // The entry is still in the books, void, with its own lines AND their reversals.
    const t = await txn(txnId);
    expect(t.status).toBe('void');
    expect(t.voidReason).toBe('Bank feed Undo');
    const all = await db.select().from(journalLines).where(eq(journalLines.transactionId, txnId));
    expect(all.filter((l) => !l.isVoidReversal)).toHaveLength(2);
    expect(all.filter((l) => l.isVoidReversal)).toHaveLength(2);
    expect(await netByAccount(txnId)).toEqual({ [c.checking]: '0.0000', [c.supplies]: '0.0000' });

    // Balances are back to what they were before the line posted.
    expect(await balanceOf(c.checking)).toBe(checkingBefore);
    expect(await balanceOf(c.supplies)).toBe(suppliesBefore);

    // The bank line is waiting again, unlinked and not flagged "Entry voided".
    const it = await item(a);
    expect(it.status).toBe('pending');
    expect(it.matchedTransactionId).toBeNull();
    expect(it.matchedJournalLineId).toBeNull();
    expect(it.entryVoidedAt).toBeNull();
    expect(it.suggestedAccountId).toBe(c.supplies);

    // Audited on the bank line and on the entry.
    const feedAudit = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityType, 'bank_feed'), eq(auditLog.entityId, a)));
    expect(feedAudit.some((x) => (x.afterData as any)?.action === 'undo' && (x.afterData as any)?.entry === 'voided')).toBe(true);
    expect(feedAudit.some((x) => (x.afterData as any)?.action === 'entry_voided')).toBe(false);
    const txnAudit = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, c.tenantId), eq(auditLog.entityType, 'transaction'), eq(auditLog.entityId, txnId)));
    expect(txnAudit.some((x) => x.action === 'void')).toBe(true);

    // A second Undo has nothing to act on.
    const again = await undo({ feedItemIds: [a], mode: 'void' });
    expect(again.json.undone).toEqual([]);
    expect(again.json.failures).toEqual([expect.objectContaining({ id: a, code: 'FEED_ITEM_NOT_ACCEPTED' })]);
    expect(await balanceOf(c.checking)).toBe(checkingBefore);

    // The line can be posted again: a fresh entry, the void one stays void.
    const repost = await accept({ items: [{ id: a }] });
    expect(repost.json.posted).toBe(1);
    const second = (await item(a)).matchedTransactionId!;
    expect(second).not.toBe(txnId);
    expect((await txn(txnId)).status).toBe('void');
    expect((await txn(second)).status).toBe('posted');
  });

  it('works for a line posted by the web paths (bulk approve)', async () => {
    const checkingBefore = await balanceOf(c.checking);
    const a = await feed('18.4000');
    const approved = await request('POST', `${BASE}/bulk-approve`, { feedItemIds: [a] });
    expect(approved.status).toBe(200);
    expect(approved.json.approved).toBe(1);
    const txnId = (await item(a)).matchedTransactionId!;
    const r = await undo({ feedItemIds: [a], mode: 'void' });
    expect(r.json.undone).toEqual([expect.objectContaining({ id: a, entry: 'voided' })]);
    expect((await txn(txnId)).status).toBe('void');
    expect((await item(a)).status).toBe('pending');
    expect(await balanceOf(c.checking)).toBe(checkingBefore);
  });

  it('refuses an entry in a completed reconciliation: nothing changes', async () => {
    const a = await feed('72.0000');
    await accept({ items: [{ id: a }] });
    const before = await item(a);
    const checkingPosted = await balanceOf(c.checking);
    await reconcileLine(before.matchedJournalLineId!);

    const r = await undo({ feedItemIds: [a], mode: 'void' });
    expect(r.status).toBe(200);
    expect(r.json.undone).toEqual([]);
    expect(r.json.failures).toEqual([expect.objectContaining({ id: a, code: 'FEED_UNDO_RECONCILED' })]);
    expect(r.json.failures[0].error).toMatch(/completed bank reconciliation/);
    const after = await item(a);
    expect(after.status).toBe('categorized');
    expect(after.matchedTransactionId).toBe(before.matchedTransactionId);
    expect((await txn(before.matchedTransactionId!)).status).toBe('posted');
    expect(await balanceOf(c.checking)).toBe(checkingPosted);
    const lines = await db.select().from(journalLines).where(eq(journalLines.transactionId, before.matchedTransactionId!));
    expect(lines.some((l) => l.isVoidReversal)).toBe(false);
  });

  it('refuses an entry dated in a closed period: nothing changes', async () => {
    const a = await feed('70.0000', { feedDate: '2026-08-01' });
    await accept({ items: [{ id: a }] });
    const txnId = (await item(a)).matchedTransactionId!;
    const checkingPosted = await balanceOf(c.checking);
    await closePeriod('2026-08-05');

    const r = await undo({ feedItemIds: [a], mode: 'void' });
    expect(r.status).toBe(200);
    expect(r.json.undone).toEqual([]);
    expect(r.json.failures).toEqual([expect.objectContaining({ id: a, code: 'TB_PERIOD_LOCKED' })]);
    expect((await item(a)).status).toBe('categorized');
    expect((await item(a)).matchedTransactionId).toBe(txnId);
    expect((await txn(txnId)).status).toBe('posted');
    expect(await balanceOf(c.checking)).toBe(checkingPosted);
  });

  it('is advertised, and a closed period opens with the closing password as it does for a delete', async () => {
    expect(DESKTOP_CAPABILITIES).toContain('feed-undo-void-v1');
    const a = await feed('64.0000', { feedDate: '2026-08-01' });
    await accept({ items: [{ id: a }] });
    const txnId = (await item(a)).matchedTransactionId!;
    await closePeriod('2026-08-05');
    const wrong = await undo({ feedItemIds: [a], mode: 'void', closingPassword: 'nope-nope-nope' });
    expect(wrong.status).toBe(403);
    expect((await txn(txnId)).status).toBe('posted');
    const ok = await undo({ feedItemIds: [a], mode: 'void', closingPassword: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.json.undone).toEqual([expect.objectContaining({ id: a, entry: 'voided' })]);
    expect((await txn(txnId)).status).toBe('void');
    expect((await item(a)).status).toBe('pending');
  });

  // The web's closed-period prompt reads these details to choose between the
  // password and the staff confirmation, and sends the Undo again with the answer.
  it('a closed-period refusal says what would open it', async () => {
    const a = await feed('63.0000', { feedDate: '2026-08-01' });
    await accept({ items: [{ id: a }] });
    await closePeriod('2026-08-05');
    const r = await undo({ feedItemIds: [a], mode: 'void' });
    expect(r.json.failures).toEqual([expect.objectContaining({
      id: a, code: 'TB_PERIOD_LOCKED',
      details: { lockDate: '2026-08-05', canOverride: false, closingPasswordRequired: true },
    })]);
  });

  it('with no closing date password: staff confirm with overrideConfirmed, and a password is refused', async () => {
    const a = await feed('62.0000', { feedDate: '2026-08-01' });
    await accept({ items: [{ id: a }] });
    const txnId = (await item(a)).matchedTransactionId!;
    await db.update(companies).set({ lockDate: '2026-08-05', closingPasswordHash: null }).where(eq(companies.id, c.companyId));

    const first = await undo({ feedItemIds: [a], mode: 'void' });
    expect(first.json.undone).toEqual([]);
    expect(first.json.failures).toEqual([expect.objectContaining({
      id: a, code: 'TB_PERIOD_LOCKED',
      details: { lockDate: '2026-08-05', canOverride: true, closingPasswordRequired: false },
    })]);
    // A screen must never send a password here: none is set, so any is wrong.
    const withPassword = await undo({ feedItemIds: [a], mode: 'void', closingPassword: PASSWORD });
    expect(withPassword.status).toBe(403);
    expect((await txn(txnId)).status).toBe('posted');

    const ok = await undo({ feedItemIds: [a], mode: 'void', overrideConfirmed: true });
    expect(ok.status).toBe(200);
    expect(ok.json.undone).toEqual([expect.objectContaining({ id: a, entry: 'voided' })]);
    expect((await txn(txnId)).status).toBe('void');
    expect((await item(a)).status).toBe('pending');
  });

  it('a transfer goes back to review on both sides and its entry is voided', async () => {
    const checkingBefore = await balanceOf(c.checking);
    const savingsBefore = await balanceOf(c.savings);
    const out = await feed('500.0000', { description: 'ZZQX ONLINE TRANSFER' });
    const inn = await feed('-500.0000', { bankConnectionId: c.savingsConn, feedDate: '2026-08-15', description: 'ZZQX ONLINE TRANSFER' });
    const t = await keyed(`${BASE}/${out}/transfer`, { otherFeedItemId: inn });
    expect(t.status).toBe(200);
    const u = await undo({ feedItemIds: [inn], mode: 'void' });
    expect(u.json.undone.map((x: any) => x.id).sort()).toEqual([out, inn].sort());
    expect(u.json.undone.every((x: any) => x.entry === 'voided')).toBe(true);
    expect((await txn(t.json.transaction.id)).status).toBe('void');
    expect((await item(out)).status).toBe('pending');
    expect((await item(inn)).status).toBe('pending');
    expect(await balanceOf(c.checking)).toBe(checkingBefore);
    expect(await balanceOf(c.savings)).toBe(savingsBefore);
  });

  it('a deposit of a received payment is voided: the payment is back in Payments Clearing and can be deposited again', async () => {
    const p = await payment('720.0000');
    const clearingBefore = await balanceOf(c.clearing);
    const checkingBefore = await balanceOf(c.checking);
    const line = await feed('-699.4600', { feedDate: '2026-08-12', suggestedAccountId: null, matchType: null });
    const dep = await keyed(`${BASE}/${line}/deposit`, { sourceTransactionIds: [p], feeLines: [{ accountId: c.fees, amount: '20.54' }] });
    expect(dep.status).toBe(200);
    const depositId = (await item(line)).matchedTransactionId!;

    const u = await undo({ feedItemIds: [line], mode: 'void' });
    expect(u.status).toBe(200);
    expect(u.json.undone).toEqual([expect.objectContaining({ id: line, kind: 'deposit', entry: 'voided' })]);
    expect((await txn(depositId)).status).toBe('void');
    expect((await txn(p)).status).toBe('posted');
    expect(await liveDepositsForSource(db, c.tenantId, p)).toHaveLength(0);
    expect(await balanceOf(c.fees)).toBe('0.0000');
    expect(await balanceOf(c.clearing)).toBe(clearingBefore);
    expect(await balanceOf(c.checking)).toBe(checkingBefore);
    expect((await item(line)).status).toBe('pending');

    const again = await feed('-720.0000', { suggestedAccountId: null, matchType: null });
    const redo = await keyed(`${BASE}/${again}/deposit`, { sourceTransactionIds: [p] });
    expect(redo.status).toBe(200);
    expect(redo.json.payments).toEqual([{ id: p, amount: '720.00' }]);
  });

  it('a match is only unlinked: the entry stays posted', async () => {
    const chk = await check('88.0000');
    const a = await feed('88.0000', { suggestedAccountId: null, matchType: null, confidenceScore: null });
    const m = await request('PUT', `${BASE}/${a}/match`, { transactionId: chk }, { 'Idempotency-Key': randomUUID() });
    expect(m.status).toBe(200);
    const checkingPosted = await balanceOf(c.checking);
    const u = await undo({ feedItemIds: [a], mode: 'void' });
    expect(u.json.undone).toEqual([expect.objectContaining({ id: a, kind: 'match', entry: 'kept' })]);
    expect((await txn(chk)).status).toBe('posted');
    expect((await item(a)).status).toBe('pending');
    expect(await balanceOf(c.checking)).toBe(checkingPosted);
  });

  it('an entry edited after it was posted is voided without FEED_UNDO_CHANGED', async () => {
    const a = await feed('33.0000');
    await accept({ items: [{ id: a }] });
    const txnId = (await item(a)).matchedTransactionId!;
    await db.update(transactions).set({ memo: 'edited after posting' }).where(eq(transactions.id, txnId));
    const r = await undo({ feedItemIds: [a], mode: 'void' });
    expect(r.status).toBe(200);
    expect(r.json.undone).toEqual([expect.objectContaining({ id: a, entry: 'voided' })]);
    expect((await txn(txnId)).status).toBe('void');
  });

  it('rejects an unknown mode', async () => {
    const a = await feed('12.0000');
    await accept({ items: [{ id: a }] });
    const r = await undo({ feedItemIds: [a], mode: 'purge' });
    expect(r.status).toBe(400);
    expect((await item(a)).status).toBe('categorized');
  });
});

describe('POST /banking/feed/undo without mode is unchanged (existing callers)', () => {
  it('still deletes the posted entry, with and without mode: delete', async () => {
    const checkingBefore = await balanceOf(c.checking);
    const a = await feed('21.0000');
    const b = await feed('22.0000');
    await accept({ items: [{ id: a }, { id: b }] });
    const ta = (await item(a)).matchedTransactionId!;
    const tb = (await item(b)).matchedTransactionId!;

    const plain = await undo({ feedItemIds: [a] });
    expect(plain.json.undone).toEqual([expect.objectContaining({ id: a, entry: 'deleted' })]);
    expect((await txn(ta)).status).toBe('deleted');

    const explicit = await undo({ feedItemIds: [b], mode: 'delete' });
    expect(explicit.json.undone).toEqual([expect.objectContaining({ id: b, entry: 'deleted' })]);
    expect((await txn(tb)).status).toBe('deleted');
    expect(await balanceOf(c.checking)).toBe(checkingBefore);
  });
});
