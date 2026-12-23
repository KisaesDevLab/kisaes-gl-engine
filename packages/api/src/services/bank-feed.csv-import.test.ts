// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Bank CSV import (training pass 0.9.247): the file is read with a real CSV
// parser and amounts are cleaned. Before, every row was split on every comma
// and the amount went through parseFloat, so a quoted "ACME, INC." shifted
// the columns (the row was dropped or imported with a wrong amount), and
// "$12.50", "(12.50)" and "1,234.50" were dropped or read as 1.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, users, sessions, companies, accounts, auditLog,
  bankConnections, bankFeedItems, transactionClassificationState,
} from '../db/schema/index.js';
import * as authService from './auth.service.js';

// The AI steps are off: only the parsing is under test.
vi.mock('./ai-categorization.service.js', () => ({
  resolvePreAiLayers: async () => null,
  categorizeFeedItemsBatch: async (_t: string, ids: string[]) =>
    new Map(ids.map((id) => [id, { error: { code: 'ai_provider_failed', message: 'off', outage: true } }])),
}));

import * as bankFeedService from './bank-feed.service.js';

let tenantId = '';
let connectionId = '';
const MAP = { date: 0, description: 1, amount: 2 };

async function cleanDb() {
  if (!tenantId) return;
  await db.delete(transactionClassificationState).where(eq(transactionClassificationState.tenantId, tenantId));
  await db.delete(bankFeedItems).where(eq(bankFeedItems.tenantId, tenantId));
  await db.delete(bankConnections).where(eq(bankConnections.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(sessions).where(
    inArray(sessions.userId, db.select({ id: users.id }).from(users).where(eq(users.tenantId, tenantId))),
  );
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  tenantId = '';
}

/** Stored rows as [description, amount], in date order. */
async function stored(): Promise<Array<[string, string]>> {
  const rows = await db.query.bankFeedItems.findMany({ where: eq(bankFeedItems.tenantId, tenantId) });
  return rows
    .sort((a, b) => String(a.feedDate).localeCompare(String(b.feedDate)))
    .map((r) => [r.originalDescription ?? '', r.amount]);
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { user } = await authService.register({
    email: `csvimp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    password: 'password123', displayName: 'CSV Import User', companyName: 'CSV Import Co',
  });
  tenantId = user.tenantId;
  const bankAccount = await db.query.accounts.findFirst({ where: eq(accounts.tenantId, tenantId) });
  const [conn] = await db.insert(bankConnections).values({
    tenantId, accountId: bankAccount!.id, provider: 'manual', institutionName: 'Test Bank',
  }).returning();
  connectionId = conn!.id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanDb();
});

describe('importFromCsv: quoted fields and written amounts', () => {
  it('keeps the columns of a row whose description or amount holds a comma', async () => {
    const csv = [
      'Date,Description,Amount',
      '2026-06-01,"ZZQX ACME, INC. PAYMENT",-15.00',
      '2026-06-02,ZZQX PLAIN VENDOR,"-1,234.50"',
      '2026-06-03,"ZZQX SAYS ""HELLO"", LLC","2,000.00"',
    ].join('\n');
    const result = await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP, undefined, 'negative');
    expect(result.items).toHaveLength(3);
    expect(result.skippedRows).toBe(0);
    expect(await stored()).toEqual([
      ['ZZQX ACME, INC. PAYMENT', '15.0000'],
      ['ZZQX PLAIN VENDOR', '1234.5000'],
      ['ZZQX SAYS "HELLO", LLC', '-2000.0000'],
    ]);
  });

  it('reads a currency sign, parentheses, a trailing minus and DR / CR', async () => {
    const csv = [
      'Date,Description,Amount',
      '2026-06-01,ZZQX DOLLAR SIGN,-$15.00',
      '2026-06-02,ZZQX PARENTHESES,(40.25)',
      '2026-06-03,ZZQX TRAILING MINUS,12.50-',
      '2026-06-04,ZZQX DEPOSIT,"$1,200.00"',
      '2026-06-05,ZZQX MARKED DEBIT,18.00 DR',
      '2026-06-06,ZZQX MARKED CREDIT,19.00 CR',
    ].join('\n');
    await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP, undefined, 'negative');
    // The feed stores money out positive. DR is money out and CR money in whatever the file's sign rule.
    expect(await stored()).toEqual([
      ['ZZQX DOLLAR SIGN', '15.0000'],
      ['ZZQX PARENTHESES', '40.2500'],
      ['ZZQX TRAILING MINUS', '12.5000'],
      ['ZZQX DEPOSIT', '-1200.0000'],
      ['ZZQX MARKED DEBIT', '18.0000'],
      ['ZZQX MARKED CREDIT', '-19.0000'],
    ]);
  });

  it('reads a file saved by Excel on Windows: byte order mark and CRLF line ends', async () => {
    const csv = '\uFEFFDate,Description,Amount\r\n2026-06-01,"ZZQX WINDOWS, FILE",10.10\r\n2026-06-02,ZZQX SECOND LINE,20.20\r\n';
    const result = await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP);
    expect(result.items).toHaveLength(2);
    expect(result.skippedRows).toBe(0);
    expect(await stored()).toEqual([
      ['ZZQX WINDOWS, FILE', '10.1000'],
      ['ZZQX SECOND LINE', '20.2000'],
    ]);
  });

  // What the old comma split imported must still import.
  it('still imports an unquoted inch mark, a blank line in the file and a compact date', async () => {
    const csv = [
      'Date,Description,Amount',
      '2026-06-01,ZZQX HOME DEPOT 2" PVC,11.00',
      '',
      '2026-06-02,ZZQX LOWES 3" ELBOW,12.00',
      '20260603,ZZQX COMPACT DATE,13.00',
      '1-Jun-2026,ZZQX NAMED MONTH,14.00',
      '',
    ].join('\r\n');
    const result = await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP);
    expect(result.skippedRows).toBe(0);
    expect(result.items).toHaveLength(4);
    expect((await stored()).map((r) => r[0]).sort()).toEqual([
      'ZZQX COMPACT DATE', 'ZZQX HOME DEPOT 2" PVC', 'ZZQX LOWES 3" ELBOW', 'ZZQX NAMED MONTH',
    ]);
  });

  it('reads debit and credit columns with written amounts', async () => {
    const csv = [
      'Date,Description,Debit,Credit',
      '2026-06-01,"ZZQX RENT, JUNE","$1,500.00",',
      '2026-06-02,ZZQX CUSTOMER DEPOSIT,,"2,250.75"',
    ].join('\n');
    await bankFeedService.importFromCsv(tenantId, connectionId, csv, { date: 0, description: 1, amount: 2, debitColumn: 2, creditColumn: 3 });
    expect(await stored()).toEqual([
      ['ZZQX RENT, JUNE', '1500.0000'],
      ['ZZQX CUSTOMER DEPOSIT', '-2250.7500'],
    ]);
  });

  it('keeps every cent of a large amount (no float)', async () => {
    const csv = 'Date,Description,Amount\n2026-06-01,ZZQX LARGE,"999,999,999,999.99"\n2026-06-02,ZZQX TENTH,0.1\n';
    await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP);
    expect(await stored()).toEqual([['ZZQX LARGE', '999999999999.9900'], ['ZZQX TENTH', '0.1000']]);
  });

  it('counts the rows it could not read instead of dropping them silently', async () => {
    const csv = [
      'Date,Description,Amount',
      '2026-06-01,ZZQX GOOD ROW,12.00',
      '2026-06-02,ZZQX NO AMOUNT,pending',
      ',ZZQX NO DATE,5.00',
      'Total,,17.00',
    ].join('\n');
    const result = await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP);
    expect(result.items).toHaveLength(1);
    expect(result.skippedRows).toBe(3);
    expect(await stored()).toEqual([['ZZQX GOOD ROW', '12.0000']]);
  });

  it('says why when no row could be read', async () => {
    const csv = 'Date,Description,Amount\n2026-06-01,ZZQX A,n/a\n2026-06-02,ZZQX B,\n';
    await expect(bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP))
      .rejects.toThrow(/2 rows had no readable date or amount/);
    expect(await stored()).toEqual([]);
  });

  it('a re-import of the same file adds nothing', async () => {
    const csv = 'Date,Description,Amount\n2026-06-01,"ZZQX ACME, INC.","$1,234.50"\n';
    expect((await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP)).items).toHaveLength(1);
    expect((await bankFeedService.importFromCsv(tenantId, connectionId, csv, MAP)).items).toHaveLength(0);
    expect(await stored()).toHaveLength(1);
  });
});
