// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-163: a bank's transaction id (OFX FITID) is unique per bank connection.
//   - two accounts of one tenant may each import a transaction with the
//     same FITID (the old tenant-wide lookup dropped the second);
//   - re-importing a file into one account adds nothing;
//   - a FITID repeated inside one file (owner 2026-12-04, replacing Q-P25z):
//     every line imports, the repeats without the FITID, the id is reported,
//     and a re-import adds nothing; such an id also imports a later file's
//     different lines that reuse it. A FITID the file doesn't repeat stays a
//     plain duplicate key, even if the bank revised the line's text or date.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, sessions, companies, accounts, auditLog, bankConnections, bankFeedItems,
  transactionClassificationState, categorizationHistory, transactions, journalLines,
} from '../db/schema/index.js';
import * as authService from './auth.service.js';
import * as bankFeedService from './bank-feed.service.js';

let tenantId = '';
let userId = '';
let connA = '';
let connB = '';

function ofx(rows: Array<{ fitid?: string; date: string; amount: string; name: string }>): string {
  const body = rows.map((r) => [
    '<STMTTRN>', '<TRNTYPE>DEBIT', `<DTPOSTED>${r.date}`, `<TRNAMT>${r.amount}`,
    ...(r.fitid ? [`<FITID>${r.fitid}`] : []), `<NAME>${r.name}`, '</STMTTRN>',
  ].join('\n')).join('\n');
  return `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>\n${body}\n</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
}

async function feedRows(connectionId: string) {
  return db.select().from(bankFeedItems)
    .where(and(eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.bankConnectionId, connectionId)));
}

async function cleanDb() {
  if (!tenantId) return;
  await db.delete(transactionClassificationState).where(eq(transactionClassificationState.tenantId, tenantId));
  await db.delete(categorizationHistory).where(eq(categorizationHistory.tenantId, tenantId));
  await db.delete(bankFeedItems).where(eq(bankFeedItems.tenantId, tenantId));
  await db.delete(bankConnections).where(eq(bankConnections.tenantId, tenantId));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(sessions).where(eq(sessions.userId, userId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  tenantId = '';
}

beforeEach(async () => {
  const { user } = await authService.register({
    email: `fitid-scope-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    password: 'password123',
    displayName: 'FITID Scope User',
    companyName: 'FITID Scope Co',
  });
  tenantId = user.tenantId;
  userId = user.id;
  const banks = await db.select().from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.accountType, 'asset')));
  // Two distinct accounts stand in for two bank accounts; the connection is
  // what scopes the FITID.
  const [a, b] = banks;
  const [ca] = await db.insert(bankConnections).values({ tenantId, accountId: a!.id, provider: 'manual', institutionName: 'A' }).returning();
  const [cb] = await db.insert(bankConnections).values({ tenantId, accountId: b!.id, provider: 'manual', institutionName: 'B' }).returning();
  connA = ca!.id;
  connB = cb!.id;
});

afterEach(cleanDb);

describe('importFromOfx FITID scope (U-163)', () => {
  it('imports the same FITID into two accounts, and a re-import into one adds nothing', async () => {
    const file = ofx([{ fitid: 'F-1', date: '20261101', amount: '-12.34', name: 'COFFEE' }]);
    const a = await bankFeedService.importFromOfx(tenantId, connA, file);
    const b = await bankFeedService.importFromOfx(tenantId, connB, file);
    expect(a.items).toHaveLength(1);
    expect(b.items).toHaveLength(1);
    expect((await feedRows(connA))[0]!.providerTransactionId).toBe('F-1');
    expect((await feedRows(connB))[0]!.providerTransactionId).toBe('F-1');

    const again = await bankFeedService.importFromOfx(tenantId, connA, file);
    expect(again.items).toHaveLength(0);
    expect(await feedRows(connA)).toHaveLength(1);
  });

  it('imports every row of a FITID repeated in one file and reports the id (different rows)', async () => {
    const file = ofx([
      { fitid: 'DUP', date: '20261102', amount: '-5.00', name: 'PARKING' },
      { fitid: 'DUP', date: '20261103', amount: '-7.50', name: 'TOLL' },
      { fitid: 'OK-1', date: '20261104', amount: '100.00', name: 'DEPOSIT' },
    ]);
    const first = await bankFeedService.importFromOfx(tenantId, connA, file);
    expect(first.items).toHaveLength(3);
    expect(first.repeatedFitids).toEqual(['DUP']);
    const rows = await feedRows(connA);
    expect(rows.map((r) => [r.providerTransactionId ?? '', r.originalDescription]).sort())
      .toEqual([['', 'TOLL'], ['DUP', 'PARKING'], ['OK-1', 'DEPOSIT']]);
    expect(rows.find((r) => r.providerTransactionId === 'OK-1')!.amount).toBe('-100.0000');

    const again = await bankFeedService.importFromOfx(tenantId, connA, file);
    expect(again.items).toHaveLength(0);
    expect(again.repeatedFitids).toEqual(['DUP']);
    expect(await feedRows(connA)).toHaveLength(3);
  });

  it('imports both of two identical rows sharing a FITID, no 500, and a re-import adds nothing', async () => {
    const row = { fitid: 'SAME', date: '20261105', amount: '-3.25', name: 'VENDING' };
    const file = ofx([row, row]);
    const first = await bankFeedService.importFromOfx(tenantId, connA, file);
    expect(first.items).toHaveLength(2);
    expect((await feedRows(connA)).map((r) => r.providerTransactionId ?? '').sort()).toEqual(['', 'SAME']);
    const again = await bankFeedService.importFromOfx(tenantId, connA, file);
    expect(again.items).toHaveLength(0);
    expect(await feedRows(connA)).toHaveLength(2);
  });

  it('a later file reusing a stored FITID on a different line imports that line; a re-import adds nothing', async () => {
    const a = ofx([{ fitid: '0', date: '20261108', amount: '-4.00', name: 'SNACK' }]);
    expect((await bankFeedService.importFromOfx(tenantId, connA, a)).items).toHaveLength(1);
    const b = ofx([
      { fitid: '0', date: '20261209', amount: '-6.50', name: 'PARKING DEC' },
      { fitid: '0', date: '20261210', amount: '-2.25', name: 'COFFEE DEC' },
    ]);
    const first = await bankFeedService.importFromOfx(tenantId, connA, b);
    expect(first.items.map((i) => i.originalDescription).sort()).toEqual(['COFFEE DEC', 'PARKING DEC']);
    expect(first.repeatedFitids).toEqual(['0']);
    expect(await feedRows(connA)).toHaveLength(3);
    const again = await bankFeedService.importFromOfx(tenantId, connA, b);
    expect(again.items).toHaveLength(0);
    expect(await feedRows(connA)).toHaveLength(3);
    // The first file again: its line is the stored FITID-0 line itself.
    expect((await bankFeedService.importFromOfx(tenantId, connA, a)).items).toHaveLength(0);
  });

  it('a later file with the stored FITID-0 line and a new FITID-0 line imports only the new one', async () => {
    const a = ofx([{ fitid: '0', date: '20261111', amount: '-4.00', name: 'SNACK NOV' }]);
    await bankFeedService.importFromOfx(tenantId, connA, a);
    const b = ofx([
      { fitid: '0', date: '20261111', amount: '-4.00', name: 'SNACK NOV' },
      { fitid: '0', date: '20261212', amount: '-5.00', name: 'SNACK DEC' },
    ]);
    const r = await bankFeedService.importFromOfx(tenantId, connA, b);
    expect(r.items.map((i) => i.originalDescription)).toEqual(['SNACK DEC']);
    expect(await feedRows(connA)).toHaveLength(2);
  });

  it('real FITIDs: an overlapping download adds only the new line, reports no repeats, and a revised description is still a duplicate', async () => {
    const a = ofx([
      { fitid: 'R-1', date: '20261101', amount: '-10.00', name: 'PENDING HARDWARE' },
      { fitid: 'R-2', date: '20261102', amount: '-20.00', name: 'GROCER' },
    ]);
    await bankFeedService.importFromOfx(tenantId, connA, a);
    const b = ofx([
      { fitid: 'R-1', date: '20261103', amount: '-10.00', name: 'HARDWARE STORE #12' }, // revised date and text
      { fitid: 'R-2', date: '20261102', amount: '-20.00', name: 'GROCER' },
      { fitid: 'R-3', date: '20261104', amount: '-30.00', name: 'FUEL' },
    ]);
    const r = await bankFeedService.importFromOfx(tenantId, connA, b);
    expect(r.items.map((i) => i.providerTransactionId)).toEqual(['R-3']);
    expect(r.repeatedFitids).toEqual([]);
    expect(await feedRows(connA)).toHaveLength(3);
  });

  it('a file of only unique FITIDs reports no repeats', async () => {
    const file = ofx([{ fitid: 'U-1', date: '20261107', amount: '-9.00', name: 'LUNCH' }]);
    const r = await bankFeedService.importFromOfx(tenantId, connA, file);
    expect(r.repeatedFitids).toEqual([]);
  });

  it('two concurrent imports of one file insert each FITID once', async () => {
    const file = ofx([
      { fitid: 'C-1', date: '20261106', amount: '-1.00', name: 'ONE' },
      { fitid: 'C-2', date: '20261106', amount: '-2.00', name: 'TWO' },
    ]);
    const results = await Promise.allSettled([
      bankFeedService.importFromOfx(tenantId, connA, file),
      bankFeedService.importFromOfx(tenantId, connA, file),
    ]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const rows = await feedRows(connA);
    expect(rows.map((r) => r.providerTransactionId).sort()).toEqual(['C-1', 'C-2']);
  });
});
