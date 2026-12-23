// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Match suggestions failed as soon as a candidate transaction had a contact:
// the vendor-name lookup built an invalid ANY(...) list.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, companies, contacts, transactions, portalReceipts } from '../db/schema/index.js';
import { suggestMatches } from './portal-receipts.service.js';

let tenantId = '';
let receiptId = '';

beforeAll(async () => {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  tenantId = (await db.insert(tenants).values({ name: 'Suggest', slug: `suggest-${stamp}` }).returning())[0]!.id;
  const companyId = (await db.insert(companies).values({ tenantId, businessName: 'Suggest Co' }).returning())[0]!.id;
  for (const [name, date] of [['Harbor Supply', '2026-07-10'], ['Lakeside Fuel', '2026-07-11']] as const) {
    const [c] = await db.insert(contacts).values({ tenantId, displayName: name, contactType: 'vendor' }).returning();
    await db.insert(transactions).values({
      tenantId, companyId, txnType: 'expense', txnDate: date, total: '42.5000', status: 'posted', contactId: c!.id,
    });
  }
  const [r] = await db.insert(portalReceipts).values({
    tenantId, companyId, captureSource: 'portal', uploadedBy: companyId, uploadedByType: 'contact',
    storageKey: 'test/suggest.pdf', filename: 'receipt.pdf',
    extractedTotal: '42.50', extractedDate: '2026-07-10', extractedVendor: 'Harbor Supply',
  }).returning();
  receiptId = r!.id;
});

afterAll(async () => {
  if (!tenantId) return;
  await db.delete(portalReceipts).where(eq(portalReceipts.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(contacts).where(eq(contacts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

describe('portal receipts — suggestMatches', () => {
  it('names the vendor of each candidate and ranks the matching one first', async () => {
    const matches = await suggestMatches(tenantId, receiptId);
    expect(matches.map((m) => m.vendor)).toEqual(['Harbor Supply', 'Lakeside Fuel']);
    expect(matches[0]!.reasons).toContain('vendor match');
  });
});
