// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// U-357 (bank-feed-account-v1) with sensitive accounts (U-33): a feed row
// accepted to an account hidden from the caller keeps its categoryAccount id,
// with accountNumber and name null; the owner sees both. Served by the real app
// (the viewer store in `authenticate`), as the other sensitive suites.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { db } from '../db/index.js';
import { bankConnections, bankFeedItems } from '../db/schema/index.js';
import { startSensitiveHarness, type SensitiveHarness } from './sensitive.test-fixtures.js';

let h: SensitiveHarness;
beforeEach(async () => { h = await startSensitiveHarness('feed-acct'); });
afterEach(async () => { await h.close(); });

async function feedRow(connId: string, amount: string): Promise<string> {
  const [row] = await db.insert(bankFeedItems).values({
    tenantId: h.tenantId, companyId: h.companyId, bankConnectionId: connId, feedDate: '2026-08-14', amount,
    description: `ZZQX PAYROLL ${amount}`, status: 'pending',
  }).returning();
  return row!.id;
}

describe('GET /banking/feed categoryAccount and hidden accounts (U-357, U-33)', () => {
  it('owner sees the number and name; a viewer without the right gets the id only', async () => {
    const [conn] = await db.insert(bankConnections).values({
      tenantId: h.tenantId, companyId: h.companyId, accountId: h.acct.bank, provider: 'manual',
    }).returning();
    const wagesRow = await feedRow(conn!.id, '4321.0900');
    const suppliesRow = await feedRow(conn!.id, '10.0000');
    for (const [id, accountId] of [[wagesRow, h.acct.wages], [suppliesRow, h.acct.supplies]] as const) {
      const r = await h.call('owner', 'PUT', `/api/v1/banking/feed/${id}/categorize`, { accountId });
      expect(r.status, r.text).toBe(200);
    }
    await h.markWages();

    const listOf = async (who: 'owner' | 'bk') => {
      const r = await h.call(who, 'GET', '/api/v1/banking/feed?status=accepted&limit=50');
      expect(r.status, r.text).toBe(200);
      return { text: r.text, byId: Object.fromEntries((r.json.data as any[]).map((x) => [x.id, x])) };
    };
    const own = await listOf('owner');
    expect(own.byId[wagesRow].categoryAccount).toEqual({ id: h.acct.wages, accountNumber: '6999', name: 'Canary Wages' });
    expect(own.byId[suppliesRow].categoryAccount).toEqual({ id: h.acct.supplies, accountNumber: '6000', name: 'Supplies' });

    const bk = await listOf('bk');
    expect(bk.byId[wagesRow].categoryAccount).toEqual({ id: h.acct.wages, accountNumber: null, name: null });
    expect(bk.byId[wagesRow].categoryAccountSplit).toBe(false);
    expect(bk.byId[suppliesRow].categoryAccount).toEqual({ id: h.acct.supplies, accountNumber: '6000', name: 'Supplies' });
    expect(bk.text).not.toContain('Canary Wages');
  });
});
