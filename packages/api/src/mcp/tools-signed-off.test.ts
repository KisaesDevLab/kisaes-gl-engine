// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The general tools (tools.ts) refuse a change dated in a month whose close
// has both sign-offs, and leave the books as they were.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, bankConnections, bankFeedItems, tbStatus, transactions } from '../db/schema/index.js';
import { addCompany, callTool, cleanMcpDb, data, failure, makeClient, makeKey, setUpSystem, type TestClient } from './practice-test-kit.js';
import { listTools } from './registry.js';
import './tools.js';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));

/** Tools that write but change nothing dated in the books. */
const NOTHING_DATED = [
  'create_contact', 'create_item', 'sync_bank_connection',
  // An open worksheet; starting, finishing and undoing one are checked.
  'update_reconciliation_lines', 'refresh_reconciliation', 'auto_clear_reconciliation', 'cancel_reconciliation',
];

let file: TestClient;
let key: string;
let bank: string;
let cost: string;
const call = (name: string, args: Record<string, unknown>) => callTool(key, name, { company_id: file.companyId, ...args });
const sign = (companyId: string | null = file.companyId, status = 'closed') => db.execute(sql`
  INSERT INTO closes (tenant_id, company_id, period_start, period_end, status)
  VALUES (${file.tenantId}, ${companyId}, '2026-05-01', '2026-06-01', ${status})`);
const posted = async () => (await db.select().from(transactions).where(eq(transactions.tenantId, file.tenantId))).map((t) => [t.id, t.status, t.txnDate]).sort();
const line = async (feedDate: string) => {
  const [conn] = await db.insert(bankConnections).values({
    tenantId: file.tenantId, companyId: file.companyId, accountId: bank, institutionName: 'Test Bank',
  }).returning();
  const [row] = await db.insert(bankFeedItems).values({
    tenantId: file.tenantId, companyId: file.companyId, bankConnectionId: conn!.id, feedDate, description: 'Shop', amount: '10.0000',
    status: 'pending', suggestedAccountId: cost,
  }).returning();
  return row!.id;
};
const expense = (date: string) => call('create_expense', { date, bank_account_id: bank, lines: [{ expenseAccountId: cost, amount: '10.00' }] });

beforeAll(async () => {
  await db.execute(sql`DELETE FROM closes`);
  await cleanMcpDb();
  await setUpSystem();
  file = await makeClient('Signed', []);
  key = await makeKey(file.ownerId, file.tenantId, 'all');
  const account = async (type: 'asset' | 'expense', name: string) => (await db.insert(accounts).values({
    tenantId: file.tenantId, companyId: file.companyId, name, accountType: type, detailType: type === 'asset' ? 'bank' : 'other_expense', isActive: true,
  }).returning())[0]!.id;
  bank = await account('asset', 'Signed Bank');
  cost = await account('expense', 'Signed Cost');
});
beforeEach(async () => { await db.execute(sql`DELETE FROM closes`); await db.delete(tbStatus); });
afterAll(async () => { await db.execute(sql`DELETE FROM closes`); await cleanMcpDb(); });

describe('changes in a signed-off month', () => {
  it('are checked by every general tool that changes something dated', () => {
    const unchecked = listTools()
      .filter((t) => t.kind === 'company' && !t.guards && !t.twoStep && !t.annotations.readOnlyHint && !t.checksSignOff)
      .map((t) => t.name).sort();
    expect(unchecked).toEqual([...NOTHING_DATED].sort());
  });

  it('are refused for new entries, voids, tags, bank lines and reconciliations, and change nothing', async () => {
    const id = data<{ id: string }>(await expense('2026-05-10')).id;
    const item = await line('2026-05-11');
    const lines = [{ accountId: cost, amount: '5.00' }];
    await sign();
    const before = await posted();
    const refused: Array<[string, Record<string, unknown>]> = [
      ['create_expense', { date: '2026-05-31', bank_account_id: bank, lines: [{ expenseAccountId: cost, amount: '10.00' }] }],
      ['create_journal_entry', { date: '2026-05-01', lines: [{ accountId: cost, debit: '1', credit: '0' }, { accountId: bank, debit: '0', credit: '1' }] }],
      ['create_deposit', { date: '2026-05-02', account_id: bank, lines }],
      ['void_transaction', { transaction_id: id }],
      ['set_transaction_tag', { transaction_id: id }],
      ['tag_transaction', { transaction_id: id, tag_ids: [] }],
      ['categorize_feed_item', { feed_item_id: item, account_id: cost }],
      ['exclude_feed_item', { feed_item_id: item }],
      ['bulk_approve_feed_items', { feed_item_ids: [item] }],
      ['match_feed_item', { feed_item_id: item, transaction_id: id }],
      ['start_reconciliation', { account_id: bank, statement_date: '2026-05-31', statement_ending_balance: '0.00' }],
      // The statement is June's, the charge is May's.
      ['start_reconciliation', {
        account_id: bank, statement_date: '2026-06-30', statement_ending_balance: '0.00', service_charge: { amount: '5.00', date: '2026-05-31', accountId: cost },
      }],
    ];
    for (const [name, args] of refused) expect([name, failure(await call(name, args))]).toEqual([name, expect.stringMatching(/^CLOSE_SIGNED_OFF.*2026-05/)]);
    expect(await posted()).toEqual(before);
    const [row] = await db.select().from(bankFeedItems).where(and(eq(bankFeedItems.tenantId, file.tenantId), eq(bankFeedItems.id, item)));
    expect(row!.status).toBe('pending');
  });

  it('stop a reconciliation from being finished or undone', async () => {
    const started = data<{ id: string }>(await call('start_reconciliation', { account_id: bank, statement_date: '2026-05-31', statement_ending_balance: '0.00' }));
    await sign();
    for (const name of ['complete_reconciliation', 'undo_reconciliation']) {
      expect(failure(await call(name, { reconciliation_id: started.id }))).toMatch(/^CLOSE_SIGNED_OFF/);
    }
    expect(failure(await call('cancel_reconciliation', { reconciliation_id: started.id }))).toBeUndefined();
  });

  it('are refused in a year whose trial balance is Complete, and only in that year', async () => {
    const id = data<{ id: string }>(await expense('2026-05-12')).id;
    await db.insert(tbStatus).values({ tenantId: file.tenantId, companyId: file.companyId, taxYear: 2026, workflowState: 'complete' });
    expect(failure(await expense('2026-03-01'))).toMatch(/^TB_COMPLETE/);
    expect(failure(await call('void_transaction', { transaction_id: id }))).toMatch(/^TB_COMPLETE/);
    expect(failure(await expense('2027-01-02'))).toBeUndefined();
  });

  it('work in other months, with one sign-off, and when only a sister company is signed off', async () => {
    await sign();
    expect(failure(await expense('2026-04-30'))).toBeUndefined();
    expect(failure(await expense('2026-06-01'))).toBeUndefined();
    await db.execute(sql`DELETE FROM closes`);
    await sign(file.companyId, 'prepared');
    expect(failure(await expense('2026-05-20'))).toBeUndefined();
    await db.execute(sql`DELETE FROM closes`);
    await sign(await addCompany(file, 'Sister Co'));
    expect(failure(await expense('2026-05-20'))).toBeUndefined();
    // A close kept for the whole file covers every company in it.
    await db.execute(sql`DELETE FROM closes`);
    await sign(null);
    expect(failure(await expense('2026-05-20'))).toMatch(/^CLOSE_SIGNED_OFF/);
  });
});
