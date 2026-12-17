// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// feed-fields-v1:
//   E1  accept / categorize take the entry's date and check number; the bank line keeps its own;
//       the closing date is checked on the posting date; Undo raises no false FEED_UNDO_CHANGED
//   E2  contactId null clears the payee
//   E3  bulk-set-tag: validation, waitingOnly (accept carries the tag, posted lines untouched)
//   Q-P26.1f  bulk-set-contact allWaiting (staged lines too, keep the account, fill an empty one)
//   E4  fill-payees (dry run, apply, ambiguous name skipped, existing payee untouched, no contact created)
//   E5  the built-in cleaner in re-clean and import (on / off)
//   E6  clean-names (AI off = 409, a mocked provider changes the description only, all failed = 502)

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
  contacts, bankConnections, bankFeedItems, bankImportBatches, transactionClassificationState,
  idempotencyKeys, userPermissions, bankFeedAcceptGroups, bankFeedAcceptGroupItems, categorizationHistory,
  tags, transactionTags, bankConnectionIdentities, bankLinkKeys,
} from '../db/schema/index.js';
import { bankingRouter } from './banking.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from '../services/auth.service.js';
import * as accountsService from '../services/accounts.service.js';
import * as ledger from '../services/ledger.service.js';
import { normalizePayeePattern } from '../services/categorization-ai.service.js';
import { DESKTOP_CAPABILITIES } from '../desktop/capabilities.js';

// E6: the provider is mocked; 'real' keeps the engine's own gate (AI off by default here).
const ai = vi.hoisted(() => ({
  mode: 'real' as 'real' | 'on',
  rows: (_txns: Array<{ description: string; amount: string | number }>) => [] as unknown[],
  calls: 0,
}));
vi.mock('../services/ai-categorization.service.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../services/ai-categorization.service.js')>();
  return {
    ...m,
    assertCategorizationEnabled: (cfg: Parameters<typeof m.assertCategorizationEnabled>[0]) => {
      if (ai.mode === 'real') m.assertCategorizationEnabled(cfg);
    },
    previewCategorize: async (...args: Parameters<typeof m.previewCategorize>) => {
      ai.calls++;
      if (ai.mode === 'real') return m.previewCategorize(...args);
      return ai.rows(args[1]) as Awaited<ReturnType<typeof m.previewCategorize>>;
    },
  };
});

let server: Server | null = null;
let port = 0;
const tenantIds: string[] = [];
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);
const PASSWORD = 'feed-fields-pass-1';
const BASE = '/api/v1/banking/feed';

interface Res { status: number; json: any }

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
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const keyed = (pathname: string, body: unknown) => request('POST', pathname, body, { 'Idempotency-Key': randomUUID() });
const accept = (body: unknown) => keyed(`${BASE}/accept`, body);
const undo = (body: unknown) => keyed(`${BASE}/undo`, body);
const post = (p: string, body: unknown) => request('POST', `${BASE}/${p}`, body);

async function cleanTenant(tid: string) {
  await db.delete(bankFeedAcceptGroupItems).where(eq(bankFeedAcceptGroupItems.tenantId, tid));
  await db.delete(bankFeedAcceptGroups).where(eq(bankFeedAcceptGroups.tenantId, tid));
  await db.delete(categorizationHistory).where(eq(categorizationHistory.tenantId, tid));
  await db.delete(transactionClassificationState).where(eq(transactionClassificationState.tenantId, tid));
  await db.delete(bankFeedItems).where(eq(bankFeedItems.tenantId, tid));
  await db.delete(bankConnectionIdentities).where(eq(bankConnectionIdentities.tenantId, tid));
  await db.delete(bankLinkKeys).where(eq(bankLinkKeys.tenantId, tid));
  await db.delete(bankImportBatches).where(eq(bankImportBatches.tenantId, tid));
  await db.delete(bankConnections).where(eq(bankConnections.tenantId, tid));
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.tenantId, tid));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tid));
  await db.delete(transactionTags).where(eq(transactionTags.tenantId, tid));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tid));
  await db.delete(transactions).where(eq(transactions.tenantId, tid));
  await db.delete(tags).where(eq(tags.tenantId, tid));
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
  checking: string; supplies: string; repairs: string; vendor: string; conn: string;
}
let c: Co;

async function makeCompany(): Promise<Co> {
  const reg = await authService.register({
    email: `fields-${suffix()}@example.com`, password: 'password123', displayName: 'Owner', companyName: 'Fields Co',
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  const checking = (await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) }))!.id;
  const supplies = (await accountsService.create(tenantId, { name: 'ZZ Supplies', accountType: 'expense', accountNumber: '6091' })).id;
  const repairs = (await accountsService.create(tenantId, { name: 'ZZ Repairs', accountType: 'expense', accountNumber: '6092' })).id;
  const [vendor] = await db.insert(contacts).values({ tenantId, contactType: 'vendor', displayName: 'Bluff Hardware' }).returning();
  const [conn] = await db.insert(bankConnections).values({ tenantId, companyId: company!.id, accountId: checking, provider: 'manual' }).returning();
  return {
    tenantId, userId: reg.user.id, token: reg.tokens.accessToken, companyId: company!.id,
    checking, supplies, repairs, vendor: vendor!.id, conn: conn!.id,
  };
}

let seq = 0;
/** A waiting money-out line with a staged suggestion and a unique amount. */
async function feed(amount: string, extra: Partial<typeof bankFeedItems.$inferInsert> = {}) {
  seq++;
  const [row] = await db.insert(bankFeedItems).values({
    tenantId: c.tenantId, companyId: c.companyId, bankConnectionId: c.conn, feedDate: '2026-08-14', amount,
    description: `ZZQX SUPPLY HOUSE ${seq}`, originalDescription: `ZZQX SUPPLY HOUSE ${seq}`, status: 'pending',
    suggestedAccountId: c.supplies, matchType: 'rule', confidenceScore: '1.00', ...extra,
  }).returning();
  return row!.id;
}

const item = async (id: string) => (await db.query.bankFeedItems.findFirst({ where: eq(bankFeedItems.id, id) }))!;
const txn = async (id: string) => (await db.query.transactions.findFirst({ where: eq(transactions.id, id) }))!;
const lineTags = async (txnId: string) => (await db.select({ tagId: journalLines.tagId, accountId: journalLines.accountId })
  .from(journalLines).where(eq(journalLines.transactionId, txnId)));
const newTag = async (name: string) => (await db.insert(tags).values({ tenantId: c.tenantId, name }).returning())[0]!.id;
const newContact = async (displayName: string, extra: Partial<typeof contacts.$inferInsert> = {}) =>
  (await db.insert(contacts).values({ tenantId: c.tenantId, contactType: 'vendor', displayName, ...extra }).returning())[0]!.id;

async function closePeriod(lockDate: string) {
  await db.update(companies).set({ lockDate, closingPasswordHash: await bcrypt.hash(PASSWORD, 4) })
    .where(eq(companies.id, c.companyId));
}

const envBefore = process.env['FEED_NAME_CLEANER'];
beforeEach(async () => {
  ai.mode = 'real';
  ai.calls = 0;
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
  if (envBefore === undefined) delete process.env['FEED_NAME_CLEANER']; else process.env['FEED_NAME_CLEANER'] = envBefore;
  if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
  await new Promise((r) => setTimeout(r, 100));
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});

describe('capabilities', () => {
  it('advertises feed-fields-v1', () => {
    expect(DESKTOP_CAPABILITIES).toContain('feed-fields-v1');
  });
});

describe('E1: the entry\'s date and check number', () => {
  it('accept posts on the owner\'s date and check number; the bank line keeps its own; Undo deletes it without FEED_UNDO_CHANGED', async () => {
    const id = await feed('41.0000', { checkNumber: 1005 });
    const res = await accept({ items: [{ id, accountId: c.repairs, date: '2026-08-20', checkNumber: '2210' }] });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ posted: 1, failures: [], skipped: [] });
    const row = await item(id);
    expect(row.feedDate).toBe('2026-08-14');
    expect(row.checkNumber).toBe(1005);
    const t = await txn(row.matchedTransactionId!);
    expect(t.txnDate).toBe('2026-08-20');
    expect(t.checkNumber).toBe(2210);

    const u = await undo({ feedItemIds: [id] });
    expect(u.status).toBe(200);
    expect(u.json.failures).toEqual([]);
    expect(u.json.undone).toMatchObject([{ id, entry: 'deleted' }]);
    expect((await item(id)).status).toBe('pending');
  });

  it('without date and checkNumber the bank line\'s are used; checkNumber null posts none', async () => {
    const a = await feed('42.0000', { checkNumber: 3607 });
    const b = await feed('43.0000', { checkNumber: 3608 });
    expect((await accept({ items: [{ id: a }, { id: b, checkNumber: null }] })).json.posted).toBe(2);
    const ta = await txn((await item(a)).matchedTransactionId!);
    expect(ta.txnDate).toBe('2026-08-14');
    expect(ta.checkNumber).toBe(3607);
    expect((await txn((await item(b)).matchedTransactionId!)).checkNumber).toBeNull();
  });

  it('the closing date is checked on the posting date: into a closed period needs the password, out of it does not', async () => {
    await closePeriod('2026-08-10');
    const into = await feed('44.0000');
    const out = await feed('45.0000', { feedDate: '2026-08-01' });
    const res = await accept({ items: [{ id: into, accountId: c.repairs, date: '2026-08-05' }, { id: out, accountId: c.repairs, date: '2026-08-12' }] });
    expect(res.json.posted).toBe(1);
    expect(res.json.failures).toMatchObject([{ id: into, code: 'TB_PERIOD_LOCKED' }]);
    expect((await txn((await item(out)).matchedTransactionId!)).txnDate).toBe('2026-08-12');

    const ok = await accept({ items: [{ id: into, accountId: c.repairs, date: '2026-08-05' }], closingPassword: PASSWORD });
    expect(ok.json).toMatchObject({ posted: 1, failures: [] });
    expect((await txn((await item(into)).matchedTransactionId!)).txnDate).toBe('2026-08-05');
  });

  it('PUT categorize takes date and checkNumber, and a closed-period date is 423 without the password', async () => {
    await closePeriod('2026-08-10');
    const id = await feed('46.0000', { checkNumber: 1007 });
    const locked = await request('PUT', `${BASE}/${id}/categorize`, { accountId: c.repairs, date: '2026-08-09' });
    expect(locked.status).toBe(423);
    expect(locked.json.error.code).toBe('TB_PERIOD_LOCKED');
    const res = await request('PUT', `${BASE}/${id}/categorize`, { accountId: c.repairs, date: '2026-08-15', checkNumber: '1008' });
    expect(res.status).toBe(200);
    expect(res.json.transaction.txnDate).toBe('2026-08-15');
    expect((await txn(res.json.transaction.id)).checkNumber).toBe(1008);
    expect((await item(id)).feedDate).toBe('2026-08-14');
  });

  it('refuses an impossible date, a non-digit or too long check number, and date with a match', async () => {
    const id = await feed('47.0000');
    for (const bad of [{ date: '2026-02-30' }, { date: '2026-8-1' }, { checkNumber: '12a' }, { checkNumber: '1234567890' }, { checkNumber: 12 }]) {
      const r = await accept({ items: [{ id, accountId: c.repairs, ...bad }] });
      expect(r.status).toBe(400);
    }
    const m = await accept({ items: [{ id, matchTransactionId: randomUUID(), date: '2026-08-15' }] });
    expect(m.status).toBe(400);
    const cat = await request('PUT', `${BASE}/${id}/categorize`, { accountId: c.repairs, checkNumber: '-5' });
    expect(cat.status).toBe(400);
    expect((await item(id)).status).toBe('pending');
  });
});

describe('E2: contactId null clears the payee', () => {
  it('categorize and accept post no payee with null, the suggested one when omitted', async () => {
    const a = await feed('51.0000', { suggestedContactId: c.vendor });
    const b = await feed('52.0000', { suggestedContactId: c.vendor });
    const d = await feed('53.0000', { suggestedContactId: c.vendor });
    const ra = await request('PUT', `${BASE}/${a}/categorize`, { accountId: c.repairs, contactId: null });
    expect(ra.status).toBe(200);
    expect((await txn(ra.json.transaction.id)).contactId).toBeNull();
    expect((await accept({ items: [{ id: b, contactId: null }, { id: d }] })).json.posted).toBe(2);
    expect((await txn((await item(b)).matchedTransactionId!)).contactId).toBeNull();
    expect((await txn((await item(d)).matchedTransactionId!)).contactId).toBe(c.vendor);
  });

  it('accept with null on a staged line drops the staged payee too', async () => {
    const id = await feed('54.0000', { status: 'assigned', assignedAccountId: c.repairs, assignedContactId: c.vendor });
    expect((await accept({ items: [{ id, contactId: null }] })).json.posted).toBe(1);
    const t = await txn((await item(id)).matchedTransactionId!);
    expect(t.contactId).toBeNull();
    expect((await lineTags(t.id)).some((l) => l.accountId === c.repairs)).toBe(true);
  });
});

describe('E3: bulk-set-tag', () => {
  it('validates the body', async () => {
    expect((await post('bulk-set-tag', { feedItemIds: [] })).status).toBe(400);
    expect((await post('bulk-set-tag', { feedItemIds: ['nope'] })).status).toBe(400);
    expect((await post('bulk-set-tag', { feedItemIds: [randomUUID()], tagId: 'nope' })).status).toBe(400);
  });

  it('waitingOnly: a pending line\'s tag reaches the entry on accept; a staged line keeps its account; a posted line is skipped', async () => {
    const tag = await newTag('Job 12');
    const pending = await feed('61.0000');
    const staged = await feed('62.0000', { status: 'assigned', assignedAccountId: c.repairs });
    const posted = await feed('63.0000');
    expect((await accept({ items: [{ id: posted }] })).json.posted).toBe(1);
    const postedTxn = (await item(posted)).matchedTransactionId!;

    const res = await post('bulk-set-tag', { feedItemIds: [pending, staged, posted], tagId: tag, waitingOnly: true });
    expect(res.status).toBe(200);
    expect(res.json.updated).toBe(2);
    expect(res.json.skipped).toEqual([{ id: posted, reason: 'already_categorized' }]);
    expect((await item(pending)).suggestedTagId).toBe(tag);
    expect((await item(staged)).assignedTagId).toBe(tag);
    expect((await lineTags(postedTxn)).every((l) => l.tagId === null)).toBe(true);

    expect((await accept({ items: [{ id: pending }, { id: staged }] })).json.posted).toBe(2);
    for (const id of [pending, staged]) {
      const lines = await lineTags((await item(id)).matchedTransactionId!);
      expect(lines.filter((l) => l.accountId !== c.checking).every((l) => l.tagId === tag)).toBe(true);
    }
  });

  it('without waitingOnly a posted entry is still re-tagged (unchanged behaviour)', async () => {
    const tag = await newTag('Job 13');
    const posted = await feed('64.0000');
    await accept({ items: [{ id: posted }] });
    const res = await post('bulk-set-tag', { feedItemIds: [posted], tagId: tag });
    expect(res.json).toEqual({ updated: 1, failures: [] });
    expect((await lineTags((await item(posted)).matchedTransactionId!)).every((l) => l.tagId === tag)).toBe(true);
  });
});

describe('Q-P26.1f: bulk-set-contact allWaiting', () => {
  it('without the flag staged lines are skipped (unchanged behaviour)', async () => {
    const pending = await feed('71.0000');
    const staged = await feed('72.0000', { status: 'assigned', assignedAccountId: c.repairs });
    const res = await post('bulk-set-contact', { feedItemIds: [pending, staged], contactId: c.vendor });
    expect(res.json).toEqual({ updated: 1, skipped: [{ id: staged, reason: 'already_assigned' }] });
    expect((await item(staged)).assignedContactId).toBeNull();
  });

  it('sets the payee on every waiting line, keeps chosen accounts, fills an empty one from the payee\'s default', async () => {
    await db.update(contacts).set({ defaultExpenseAccountId: c.repairs }).where(eq(contacts.id, c.vendor));
    const withAccount = await feed('73.0000');
    const empty = await feed('74.0000', { suggestedAccountId: null, matchType: null, confidenceScore: null });
    const staged = await feed('75.0000', { status: 'assigned', assignedAccountId: c.supplies });
    const posted = await feed('76.0000');
    await accept({ items: [{ id: posted }] });

    const res = await post('bulk-set-contact', { feedItemIds: [withAccount, empty, staged, posted], contactId: c.vendor, allWaiting: true });
    expect(res.status).toBe(200);
    expect(res.json.updated).toBe(3);
    expect(res.json.skipped).toEqual([{ id: posted, reason: 'already_categorized' }]);
    expect(res.json.accountsFilled).toEqual([{ id: empty, accountId: c.repairs, source: 'default' }]);

    expect(await item(withAccount)).toMatchObject({ suggestedContactId: c.vendor, suggestedAccountId: c.supplies, matchType: 'rule' });
    expect(await item(empty)).toMatchObject({ suggestedContactId: c.vendor, suggestedAccountId: c.repairs, matchType: 'history', confidenceScore: '0.95' });
    expect(await item(staged)).toMatchObject({ status: 'assigned', assignedContactId: c.vendor, assignedAccountId: c.supplies });

    // Accept posts the payee and the filled account.
    expect((await accept({ items: [{ id: empty }, { id: staged }] })).json.posted).toBe(2);
    expect((await txn((await item(empty)).matchedTransactionId!)).contactId).toBe(c.vendor);
    expect((await txn((await item(staged)).matchedTransactionId!)).contactId).toBe(c.vendor);
  });

  it('a payee with no default takes the account of its latest entry; null clears and keeps accounts', async () => {
    const other = await newContact('Rivera Remodel');
    await ledger.postTransaction(c.tenantId, {
      txnType: 'expense', txnDate: '2026-07-01', contactId: other, total: '10.0000',
      lines: [{ accountId: c.repairs, debit: '10.0000', credit: '0' }, { accountId: c.checking, debit: '0', credit: '10.0000' }],
    }, c.userId, c.companyId);
    const empty = await feed('77.0000', { suggestedAccountId: null, matchType: null, confidenceScore: null });
    const res = await post('bulk-set-contact', { feedItemIds: [empty], contactId: other, allWaiting: true });
    expect(res.json.accountsFilled).toEqual([{ id: empty, accountId: c.repairs, source: 'recent' }]);
    expect((await item(empty)).confidenceScore).toBe('0.80');

    const cleared = await post('bulk-set-contact', { feedItemIds: [empty], contactId: null, allWaiting: true });
    expect(cleared.json).toMatchObject({ updated: 1, accountsFilled: [] });
    expect(await item(empty)).toMatchObject({ suggestedContactId: null, suggestedAccountId: c.repairs });
  });
});

describe('E4: fill-payees', () => {
  it('dry run proposes from history and an exact name; apply writes them; ambiguous and existing payees are left alone', async () => {
    const historyVendor = await newContact('Acme Paper Co');
    const raw = 'ACH DEBIT ACME PAPER 0099';
    await db.insert(categorizationHistory).values({
      tenantId: c.tenantId, payeePattern: normalizePayeePattern(raw), accountId: c.supplies, contactId: historyVendor,
      timesConfirmed: 5, timesOverridden: 0,
    });
    await newContact('Twin Name');
    await newContact('twin name');
    const fromHistory = await feed('81.0000', { description: 'Acme Paper', originalDescription: raw });
    const byName = await feed('82.0000', { description: 'BLUFF HARDWARE', status: 'assigned', assignedAccountId: c.repairs });
    const ambiguous = await feed('83.0000', { description: 'Twin Name' });
    const hasPayee = await feed('84.0000', { description: 'Bluff Hardware', suggestedContactId: historyVendor });
    const nothing = await feed('85.0000', { description: 'Nobody Known' });
    const contactsBefore = (await db.select().from(contacts).where(eq(contacts.tenantId, c.tenantId))).length;

    const dry = await post('fill-payees', { allPending: true, dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.json.filled).toBe(0);
    expect(dry.json.truncated).toBe(false);
    expect(dry.json.scanned).toBe(4);
    const proposals = [...dry.json.proposals].sort((x: any, y: any) => x.id.localeCompare(y.id));
    expect(proposals).toEqual([
      { id: fromHistory, contactId: historyVendor, contactName: 'Acme Paper Co', source: 'history' },
      { id: byName, contactId: c.vendor, contactName: 'Bluff Hardware', source: 'name' },
    ].sort((x, y) => x.id.localeCompare(y.id)));
    expect((await item(fromHistory)).suggestedContactId).toBeNull();

    const res = await post('fill-payees', { feedItemIds: [fromHistory, byName, ambiguous, hasPayee, nothing] });
    expect(res.json.filled).toBe(2);
    expect(await item(fromHistory)).toMatchObject({ suggestedContactId: historyVendor, suggestedAccountId: c.supplies });
    expect(await item(byName)).toMatchObject({ assignedContactId: c.vendor, suggestedContactId: null, assignedAccountId: c.repairs });
    expect((await item(ambiguous)).suggestedContactId).toBeNull();
    expect((await item(hasPayee)).suggestedContactId).toBe(historyVendor);
    expect((await item(nothing)).suggestedContactId).toBeNull();
    expect((await db.select().from(contacts).where(eq(contacts.tenantId, c.tenantId))).length).toBe(contactsBefore);
  });

  it('needs exactly one selector', async () => {
    expect((await post('fill-payees', {})).status).toBe(400);
    expect((await post('fill-payees', { allPending: true, feedItemIds: [randomUUID()] })).status).toBe(400);
  });
});

describe('E5: the built-in cleaner in the pipelines', () => {
  const RAW = 'POS PURCHASE BLUE BOTTLE COFFEE #0412 OAKLAND CA';
  it('re-clean writes the built-in name when it is on, the legacy one when off; the bank text stays', async () => {
    process.env['FEED_NAME_CLEANER'] = 'builtin';
    const id = await feed('91.0000', { description: RAW, originalDescription: RAW });
    expect((await post('bulk-recleanse', { feedItemIds: [id] })).status).toBe(200);
    expect(await item(id)).toMatchObject({ description: 'Blue Bottle Coffee', originalDescription: RAW });

    process.env['FEED_NAME_CLEANER'] = 'legacy';
    const id2 = await feed('92.0000', { description: 'ONLINE TRANSFER TO CARD 1234', originalDescription: 'ONLINE TRANSFER TO CARD 1234' });
    await post('bulk-recleanse', { feedItemIds: [id2] });
    expect((await item(id2)).description).toBe('Online Transfer To Card');
    process.env['FEED_NAME_CLEANER'] = 'builtin';
    await post('bulk-recleanse', { feedItemIds: [id2] });
    expect((await item(id2)).description).toBe('Online Transfer to Card 1234');
  });

  it('a bank-file import names lines with the built-in cleaner when it is on', async () => {
    process.env['FEED_NAME_CLEANER'] = 'builtin';
    const res = await request('POST', `${BASE}/import-batch`, {
      accountId: c.checking, format: 'qfx', fileName: 'operating.qfx', sourceFileSha256: 'b'.repeat(64), sectionIndex: 0,
      sectionStart: null, sectionEnd: null, amountsFlipped: false, dryRun: false,
      rows: [
        { line: 1, date: '2026-11-01', amount: '45.10', description: 'CHECKCARD 1129 JOES PIZZA SAN JOSE CA 24431064333100101234567', fitid: 'F-1' },
        { line: 2, date: '2026-11-02', amount: '120.00', description: 'CHECK 3607', fitid: 'F-2', checkNumber: 3607 },
      ],
    }, { 'Idempotency-Key': randomUUID() });
    expect(res.status).toBe(200);
    for (let i = 0; i < 400; i++) {
      const [b] = await db.select({ p: bankImportBatches.postProcessing }).from(bankImportBatches).where(eq(bankImportBatches.id, res.json.batchId));
      if (b && b.p !== 'scheduled') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const rows = await db.select({ d: bankFeedItems.description }).from(bankFeedItems).where(eq(bankFeedItems.tenantId, c.tenantId));
    expect(rows.map((r) => r.d).sort()).toEqual(['Check 3607', 'Joes Pizza']);

    // The cleaner dropped the bank's reference; search still finds the line by it.
    const found = await request('GET', `${BASE}?search=24431064333100101234567`);
    expect(found.status).toBe(200);
    expect(found.json.total).toBe(1);
    expect(found.json.data.map((r: any) => r.description)).toEqual(['Joes Pizza']);
    const byCode = await request('GET', `${BASE}?search=checkcard%201129`);
    expect(byCode.json.total).toBe(1);
    expect(byCode.json.data[0].originalDescription).toContain('CHECKCARD 1129');
  });
});

describe('E6: clean-names (AI on request)', () => {
  it('AI off is 409 AI_OFF and nothing is sent or written', async () => {
    const id = await feed('101.0000', { description: 'ZZQX RAW NAME' });
    const res = await post('clean-names', { feedItemIds: [id] });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('AI_OFF');
    expect(ai.calls).toBe(0);
    expect((await item(id)).description).toBe('ZZQX RAW NAME');
  });

  it('a provider reply changes the description only; posted lines are not sent', async () => {
    ai.mode = 'on';
    ai.rows = (txns) => txns.map((t, index) => ({
      index, cleanedName: t.description.includes('BLF') ? 'bluff hardware' : 'SUNRISE BAKERY', suggestedAccountId: c.repairs,
      suggestedAccountName: 'ZZ Repairs', tagId: null, tagName: null, confidence: 0.99,
    }));
    const a = await feed('102.0000', { description: 'ZZQX BLF HDW 0042', originalDescription: 'ZZQX BLF HDW 0042', suggestedAccountId: c.supplies });
    const b = await feed('103.0000', { description: 'SUNRISE BKRY', originalDescription: 'SUNRISE BKRY', suggestedAccountId: null });
    const posted = await feed('104.0000');
    await accept({ items: [{ id: posted }] });
    const before = await item(a);

    const res = await post('clean-names', { feedItemIds: [a, b, posted] });
    expect(res.status).toBe(200);
    expect(ai.calls).toBe(1);
    expect(res.json.failures).toEqual([]);
    expect(res.json.nextAfterId).toBeNull();
    const cleaned = new Map(res.json.cleaned.map((x: any) => [x.id, x.description]));
    expect(cleaned.get(a)).toBe('Bluff Hardware');
    expect(cleaned.get(b)).toBe('Sunrise Bakery');
    expect(cleaned.has(posted)).toBe(false);

    const after = await item(a);
    expect(after.description).toBe('Bluff Hardware');
    expect(after.originalDescription).toBe('ZZQX BLF HDW 0042');
    for (const k of ['amount', 'suggestedAccountId', 'suggestedContactId', 'suggestedTagId', 'assignedAccountId', 'memo', 'feedDate', 'status'] as const) {
      expect(after[k]).toEqual(before[k]);
    }
    expect((await item(b)).suggestedAccountId).toBeNull();
    expect((await db.select().from(contacts).where(eq(contacts.tenantId, c.tenantId))).length).toBe(1);
  });

  it('a provider that fails for every line is 502 AI_UNAVAILABLE and nothing changes', async () => {
    ai.mode = 'on';
    ai.rows = (txns) => txns.map((_t, index) => ({
      index, cleanedName: null, suggestedAccountId: null, suggestedAccountName: null, tagId: null, tagName: null, confidence: null, error: 'timeout',
    }));
    const id = await feed('105.0000', { description: 'ZZQX RAW' });
    const res = await post('clean-names', { allPending: true });
    expect(res.status).toBe(502);
    expect(res.json.error.code).toBe('AI_UNAVAILABLE');
    expect((await item(id)).description).toBe('ZZQX RAW');
  });
});
