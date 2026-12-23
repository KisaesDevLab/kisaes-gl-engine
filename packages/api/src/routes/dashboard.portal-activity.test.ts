// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Dashboard "receipts to review": nothing reads an uploaded receipt on its
// own, so a new upload stays `pending_ocr` until staff attach or dismiss it.
// The count left that state out, so the dashboard said there was nothing to
// look at while the Receipts Inbox was filling up.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, companies, portalReceipts, tenantFeatureFlags } from '../db/schema/index.js';
import { computePortalActivity } from './dashboard.routes.js';

const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const userId = '00000000-0000-0000-0000-0000000000ad';
let tenantId = '';
let otherTenantId = '';

beforeAll(async () => {
  const [t] = await db.insert(tenants).values({ name: `Dash ${stamp}`, slug: `dash-${stamp}` }).returning();
  const [o] = await db.insert(tenants).values({ name: `DashO ${stamp}`, slug: `dasho-${stamp}` }).returning();
  tenantId = t!.id;
  otherTenantId = o!.id;
  const [c] = await db.insert(companies).values({ tenantId, businessName: 'Dash Co' }).returning();
  const [oc] = await db.insert(companies).values({ tenantId: otherTenantId, businessName: 'Other Co' }).returning();
  await db.insert(tenantFeatureFlags).values({ tenantId, flagKey: 'RECEIPT_PWA_V1', enabled: true });
  const receipt = (status: string, tenant = tenantId, company = c!.id) => ({
    tenantId: tenant, companyId: company, uploadedBy: userId, uploadedByType: 'bookkeeper',
    storageKey: `k-${status}-${Math.random()}`, filename: `${status}.png`, status,
  });
  await db.insert(portalReceipts).values([
    receipt('pending_ocr'),
    receipt('pending_ocr'),
    receipt('unmatched'),
    receipt('ocr_failed'),
    receipt('auto_matched'),
    receipt('dismissed'),
    // Another tenant's upload never counts.
    receipt('pending_ocr', otherTenantId, oc!.id),
  ]);
});

afterAll(async () => {
  for (const id of [tenantId, otherTenantId]) {
    if (!id) continue;
    await db.delete(portalReceipts).where(eq(portalReceipts.tenantId, id));
    await db.delete(tenantFeatureFlags).where(eq(tenantFeatureFlags.tenantId, id));
    await db.delete(companies).where(eq(companies.tenantId, id));
    await db.delete(tenants).where(eq(tenants.id, id));
  }
});

describe('dashboard portal activity: receipts to review', () => {
  it('counts uploads still waiting to be read, with unmatched and failed ones', async () => {
    const activity = await computePortalActivity(tenantId);
    expect(activity?.receiptsToReview).toBe(4);
  });
});
