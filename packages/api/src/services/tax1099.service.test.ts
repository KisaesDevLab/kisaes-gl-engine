// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Tax1099 e-filing: firm-level encrypted settings + the submitter rule
// (super-admin / firm_admin / accountant only) + end-to-end submission
// with the HTTP adapter mocked.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';

vi.mock('./tax1099-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tax1099-client.js')>();
  return {
    ...actual,
    createSession: vi.fn(async () => ({ token: 'tok', baseUrl: 'https://mock' })),
    submitForms: vi.fn(async () => ({ referenceId: 'TEST-REF-1', raw: {} })),
    checkStatus: vi.fn(async () => ({ status: 'accepted', message: 'Accepted by IRS', raw: {} })),
  };
});

import { db } from '../db/index.js';
import {
  tenants, users, sessions, accounts, companies, auditLog, contacts,
  transactions, journalLines, tags, transactionTags,
  firms, firmUsers, tenantFirmAssignments, firmIntegrations,
  annual1099Filings,
} from '../db/schema/index.js';
import { vendor1099AccountMappings } from '../db/schema/portal-1099.js';
import * as ledger from './ledger.service.js';
import * as firmIntSvc from './firm-integrations.service.js';
import * as tax1099 from './tax1099.service.js';
import * as client from './tax1099-client.js';
import { submit1099FilingSchema } from '@kis-books/shared';

let tenantId: string;
let firmId: string;

// Tenant/firm-scoped cleanup — unscoped deletes would nuke concurrently
// running suites' rows on the shared test DB. Only touch our fixtures.
async function cleanDb() {
  if (!tenantId) return;
  await db.delete(annual1099Filings).where(eq(annual1099Filings.tenantId, tenantId));
  await db.delete(vendor1099AccountMappings).where(eq(vendor1099AccountMappings.tenantId, tenantId));
  // firm_* tables have no tenant_id — scope by this file's firm fixture.
  await db.delete(firmIntegrations).where(eq(firmIntegrations.firmId, firmId));
  await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, tenantId));
  await db.delete(firmUsers).where(eq(firmUsers.firmId, firmId));
  await db.delete(firms).where(eq(firms.id, firmId));
  await db.delete(transactionTags).where(eq(transactionTags.tenantId, tenantId));
  await db.delete(tags).where(eq(tags.tenantId, tenantId));
  await db.delete(journalLines).where(eq(journalLines.tenantId, tenantId));
  await db.delete(transactions).where(eq(transactions.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(contacts).where(eq(contacts.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  // sessions has no tenant_id — scope through this tenant's users.
  await db.delete(sessions).where(
    inArray(sessions.userId, db.select({ id: users.id }).from(users).where(eq(users.tenantId, tenantId))),
  );
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  tenantId = '';
  firmId = '';
}

beforeEach(async () => {
  vi.clearAllMocks();
  await cleanDb();
  const [t] = await db.insert(tenants).values({ name: 'T99', slug: `t99-${Date.now()}` }).returning();
  tenantId = t!.id;
  const [f] = await db.insert(firms).values({ name: 'CPA Firm', slug: `cpa-${Date.now()}` }).returning();
  firmId = f!.id;
  await db.insert(tenantFirmAssignments).values({ tenantId, firmId, isActive: true });
  await db.insert(companies).values({
    tenantId, businessName: 'Payer Co', legalName: 'Payer Co LLC', ein: '12-3456789',
    addressLine1: '1 Main St', city: 'Monett', state: 'MO', zip: '65708',
    entityType: 'sole_prop', setupComplete: true,
  });
});

afterEach(async () => {
  await cleanDb();
});

async function configureIntegration() {
  await firmIntSvc.saveTax1099Settings(firmId, {
    isEnabled: true, environment: 'sandbox',
    apiKey: 'key-123', username: 'user@firm.com', password: 'pw-123',
  });
}

describe('firm-level settings', () => {
  it('stores credentials encrypted, exposes has* only, honors the 3-state sentinel', async () => {
    await configureIntegration();
    const view = await firmIntSvc.getTax1099Settings(firmId);
    expect(view.hasApiKey).toBe(true);
    expect(view.hasPassword).toBe(true);
    expect((view as any).apiKey).toBeUndefined(); // never returned

    // Ciphertext at rest, not plaintext.
    const [row] = await db.select().from(firmIntegrations).where(eq(firmIntegrations.firmId, firmId));
    expect(row!.apiKeyEncrypted).not.toContain('key-123');

    // '' keeps; null clears.
    await firmIntSvc.saveTax1099Settings(firmId, { apiKey: '' });
    expect((await firmIntSvc.getTax1099Settings(firmId)).hasApiKey).toBe(true);
    await firmIntSvc.saveTax1099Settings(firmId, { apiKey: null });
    expect((await firmIntSvc.getTax1099Settings(firmId)).hasApiKey).toBe(false);

    // Decryption round-trip for the client.
    await firmIntSvc.saveTax1099Settings(firmId, { apiKey: 'key-456' });
    const creds = await firmIntSvc.getTax1099Credentials(firmId);
    expect(creds.apiKey).toBe('key-456');
    expect(creds.username).toBe('user@firm.com');
  });
});

describe('submitter rule', () => {
  it('allows accountant, firm_admin, super-admin; denies bookkeeper and owner', async () => {
    const [staff] = await db.insert(users).values({
      tenantId, email: `fa-${Date.now()}@x.com`, passwordHash: 'x', displayName: 'FA', role: 'bookkeeper',
    }).returning();
    await db.insert(firmUsers).values({ firmId, userId: staff!.id, firmRole: 'firm_admin', isActive: true });

    const cases: Array<[tax1099.SubmitterContext, boolean]> = [
      [{ userId: randomUUID(), userRole: 'accountant', isSuperAdmin: false }, true],
      [{ userId: randomUUID(), userRole: 'bookkeeper', isSuperAdmin: true }, true],
      [{ userId: staff!.id, userRole: 'bookkeeper', isSuperAdmin: false }, true], // firm_admin
      [{ userId: randomUUID(), userRole: 'bookkeeper', isSuperAdmin: false }, false],
      [{ userId: randomUUID(), userRole: 'owner', isSuperAdmin: false }, false],
      [{ userId: randomUUID(), userRole: 'readonly', isSuperAdmin: false }, false],
    ];
    for (const [ctx, expected] of cases) {
      const { allowed } = await tax1099.canSubmit(tenantId, ctx);
      expect(allowed, `${ctx.userRole}/${ctx.isSuperAdmin}`).toBe(expected);
    }
  });

  it('submitFilings rejects a disallowed role before any network call', async () => {
    await configureIntegration();
    await expect(tax1099.submitFilings(tenantId,
      { userId: randomUUID(), userRole: 'bookkeeper', isSuperAdmin: false },
      { taxYear: 2026, formType: '1099-NEC' },
    )).rejects.toThrow(/firm admin or an accountant/i);
    expect(client.createSession).not.toHaveBeenCalled();
  });
});

describe('submission end-to-end (client mocked)', () => {
  it('assembles payer + recipients, records the filing, and refreshes status', async () => {
    await configureIntegration();
    // Vendor with TIN + address, an expense account mapped to NEC-1,
    // and $1,200 of posted payments.
    const [checking] = await db.insert(accounts).values({ tenantId, name: 'Checking', accountNumber: '1000', accountType: 'asset', detailType: 'checking' }).returning();
    const [expAcct] = await db.insert(accounts).values({ tenantId, name: 'Contract Labor', accountNumber: '6100', accountType: 'expense' }).returning();
    const [vendor] = await db.insert(contacts).values({
      tenantId, displayName: 'Jane Contractor', contactType: 'vendor',
      is1099Eligible: true, taxId: '123-45-6789',
      billingLine1: '9 Oak Ave', billingCity: 'Monett', billingState: 'MO', billingZip: '65708',
    }).returning();
    await db.insert(vendor1099AccountMappings).values({ tenantId, accountId: expAcct!.id, formBox: 'NEC-1' });
    await ledger.postTransaction(tenantId, {
      txnType: 'expense', txnDate: '2026-06-01', memo: 'contract work', contactId: vendor!.id,
      lines: [
        { accountId: expAcct!.id, debit: '2400', credit: '0' },
        { accountId: checking!.id, debit: '0', credit: '2400' },
      ],
    });

    const result = await tax1099.submitFilings(tenantId,
      { userId: vendor!.id /* any uuid */, userRole: 'accountant', isSuperAdmin: false },
      { taxYear: 2026, formType: '1099-NEC' },
    );
    expect(result.providerReference).toBe('TEST-REF-1');
    expect(result.vendorCount).toBe(1);
    expect(result.totalAmount).toBeCloseTo(2400, 2);

    // Adapter got a complete payer + recipient payload.
    const submitArgs = (client.submitForms as any).mock.calls[0][1];
    expect(submitArgs.payer.ein).toBe('12-3456789');
    expect(submitArgs.recipients[0].tin).toBe('123-45-6789');
    expect(submitArgs.recipients[0].boxes['1']).toBeCloseTo(2400, 2);

    // Filing row: tax1099 format, submitted, masked snapshot only.
    const [filing] = await db.select().from(annual1099Filings)
      .where(and(eq(annual1099Filings.tenantId, tenantId), eq(annual1099Filings.id, result.filingId)));
    expect(filing!.exportFormat).toBe('tax1099');
    expect(filing!.submissionStatus).toBe('submitted');
    expect(filing!.providerReference).toBe('TEST-REF-1');
    expect(JSON.stringify(filing!.detailsJson)).not.toContain('123-45-6789');

    // Status refresh maps the provider response onto the row.
    const refreshed = await tax1099.refreshFilingStatus(tenantId, result.filingId);
    expect(refreshed.status).toBe('accepted');
    const [after] = await db.select().from(annual1099Filings)
      .where(eq(annual1099Filings.id, result.filingId));
    expect(after!.submissionStatus).toBe('accepted');
  });
});

// Training bug-fix pass 0.9.247 (tb-tax item a): "Submit to Tax1099" could be
// pressed twice for the same year and vendors, and both went to the IRS.
describe('resubmit guard', () => {
  const accountant = (): tax1099.SubmitterContext => ({ userId: randomUUID(), userRole: 'accountant', isSuperAdmin: false });
  const NEC_2026 = { taxYear: 2026, formType: '1099-NEC' as const };

  async function seedVendor(name: string, amount: string) {
    const existing = await db.select().from(accounts).where(eq(accounts.tenantId, tenantId));
    let checking = existing.find((a) => a.accountNumber === '1000');
    let expAcct = existing.find((a) => a.accountNumber === '6100');
    if (!checking) [checking] = await db.insert(accounts).values({ tenantId, name: 'Checking', accountNumber: '1000', accountType: 'asset', detailType: 'checking' }).returning();
    if (!expAcct) {
      [expAcct] = await db.insert(accounts).values({ tenantId, name: 'Contract Labor', accountNumber: '6100', accountType: 'expense' }).returning();
      await db.insert(vendor1099AccountMappings).values({ tenantId, accountId: expAcct!.id, formBox: 'NEC-1' });
    }
    const [vendor] = await db.insert(contacts).values({
      tenantId, displayName: name, contactType: 'vendor',
      is1099Eligible: true, taxId: '123-45-6789',
      billingLine1: '9 Oak Ave', billingCity: 'Monett', billingState: 'MO', billingZip: '65708',
    }).returning();
    await ledger.postTransaction(tenantId, {
      txnType: 'expense', txnDate: '2026-06-01', memo: 'contract work', contactId: vendor!.id,
      lines: [
        { accountId: expAcct!.id, debit: amount, credit: '0' },
        { accountId: checking!.id, debit: '0', credit: amount },
      ],
    });
    return vendor!;
  }
  const filingRows = () => db.select().from(annual1099Filings).where(eq(annual1099Filings.tenantId, tenantId));
  const setEnvironment = (environment: 'sandbox' | 'production') => firmIntSvc.saveTax1099Settings(firmId, { environment });

  it('records the environment on the filing', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const first = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    const [row] = await filingRows();
    expect(row!.id).toBe(first.filingId);
    expect(row!.environment).toBe('sandbox');
  });

  it('refuses a second submission of the same vendors and sends nothing', async () => {
    await configureIntegration();
    const vendor = await seedVendor('Jane Contractor', '2400');
    const first = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    expect(client.submitForms).toHaveBeenCalledTimes(1);

    const second = await tax1099.submitFilings(tenantId, accountant(), NEC_2026).then(() => null, (e: unknown) => e);
    expect(second).toMatchObject({ statusCode: 409, code: 'TAX1099_ALREADY_SUBMITTED' });
    const details = (second as { details: Record<string, any> }).details;
    expect(details['overlapCount']).toBe(1);
    expect(details['overlapVendors']).toEqual(['Jane Contractor']);
    expect(details['environment']).toBe('sandbox');
    expect(details['priorFilings']).toHaveLength(1);
    expect(details['priorFilings'][0]).toMatchObject({
      id: first.filingId, submissionStatus: 'submitted', providerReference: 'TEST-REF-1', vendorCount: 1, overlapCount: 1,
    });
    expect(typeof details['priorFilings'][0].submittedAt).toBe('string');
    // No full TIN in the refusal.
    expect(JSON.stringify(details)).not.toContain('123-45-6789');
    // Nothing went to the provider and nothing was recorded.
    expect(client.submitForms).toHaveBeenCalledTimes(1);
    expect(await filingRows()).toHaveLength(1);
    expect(vendor.id).toBeTruthy();
  });

  it('still blocks after the first filing was accepted or is processing', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const first = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    for (const status of ['accepted', 'processing']) {
      await db.update(annual1099Filings).set({ submissionStatus: status }).where(eq(annual1099Filings.id, first.filingId));
      await expect(tax1099.submitFilings(tenantId, accountant(), NEC_2026)).rejects.toMatchObject({ code: 'TAX1099_ALREADY_SUBMITTED' });
    }
    expect(client.submitForms).toHaveBeenCalledTimes(1);
  });

  it('files again when allowResubmit is sent, and the audit row says so', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const first = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    const again = await tax1099.submitFilings(tenantId, accountant(), { ...NEC_2026, allowResubmit: true });
    expect(again.filingId).not.toBe(first.filingId);
    expect(client.submitForms).toHaveBeenCalledTimes(2);
    expect(await filingRows()).toHaveLength(2);

    const audits = await db.select().from(auditLog)
      .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'tax1099_submission')));
    const byFiling = new Map(audits.map((a) => [a.entityId, a.afterData as Record<string, unknown>]));
    expect(byFiling.get(first.filingId)).not.toHaveProperty('resubmit');
    expect(byFiling.get(again.filingId)).toMatchObject({ resubmit: true, resubmitOverlapCount: 1, resubmitOfFilingIds: [first.filingId] });
    // The request schema carries the flag through (a stripped flag would refuse for ever).
    expect(submit1099FilingSchema.parse({ ...NEC_2026, allowResubmit: true }).allowResubmit).toBe(true);
    expect(submit1099FilingSchema.parse(NEC_2026).allowResubmit).toBeUndefined();
  });

  it('a rejected or failed earlier filing does not block', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const first = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    await db.update(annual1099Filings).set({ submissionStatus: 'rejected' }).where(eq(annual1099Filings.id, first.filingId));
    const second = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    await db.update(annual1099Filings).set({ submissionStatus: 'error' }).where(eq(annual1099Filings.id, second.filingId));
    await expect(tax1099.submitFilings(tenantId, accountant(), NEC_2026)).resolves.toMatchObject({ vendorCount: 1 });
    expect(client.submitForms).toHaveBeenCalledTimes(3);
  });

  it('a sandbox test submission does not block the production filing, but an old row without an environment does', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const sandbox = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    await setEnvironment('production');
    const production = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    const rows = await filingRows();
    expect(rows.find((r) => r.id === production.filingId)!.environment).toBe('production');
    // Now production is blocked by its own filing only.
    const refused = await tax1099.submitFilings(tenantId, accountant(), NEC_2026).then(() => null, (e: unknown) => e);
    expect((refused as { details: Record<string, any> }).details['priorFilings'].map((f: { id: string }) => f.id)).toEqual([production.filingId]);

    // A filing from before the environment was recorded reads as production.
    await db.delete(annual1099Filings).where(eq(annual1099Filings.id, production.filingId));
    await db.update(annual1099Filings).set({ environment: null }).where(eq(annual1099Filings.id, sandbox.filingId));
    await expect(tax1099.submitFilings(tenantId, accountant(), NEC_2026)).rejects.toMatchObject({ code: 'TAX1099_ALREADY_SUBMITTED' });
    await setEnvironment('sandbox');
    await expect(tax1099.submitFilings(tenantId, accountant(), NEC_2026)).resolves.toMatchObject({ vendorCount: 1 });
  });

  it('does not count CSV exports, corrections, other years or vendors that were not in the earlier filing', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const base = {
      tenantId, taxYear: 2026, formType: '1099-NEC', vendorCount: 1, totalAmount: '2400.0000',
      exportedBy: randomUUID(), submissionStatus: 'accepted', submittedAt: new Date(), environment: 'sandbox',
    };
    const someoneElse = [{ contactId: randomUUID(), displayName: 'Other Vendor', amount: 900 }];
    const [live] = await db.insert(annual1099Filings).values({ ...base, exportFormat: 'tax1099', detailsJson: someoneElse }).returning();
    await db.insert(annual1099Filings).values([
      { ...base, exportFormat: 'generic', submissionStatus: null, environment: null, detailsJson: null }, // CSV export
      { ...base, exportFormat: 'tax1099', correctionOf: live!.id, detailsJson: null },                      // a correction
      { ...base, exportFormat: 'tax1099', taxYear: 2025, detailsJson: null },                              // another year
      { ...base, exportFormat: 'tax1099', formType: '1099-MISC', detailsJson: null },                      // another form
    ]);
    await expect(tax1099.submitFilings(tenantId, accountant(), NEC_2026)).resolves.toMatchObject({ vendorCount: 1 });
  });

  it('names only the vendors that were filed before when a new vendor joins', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    await seedVendor('New Roofer', '2600'); // above the 2026 threshold
    const refused = await tax1099.submitFilings(tenantId, accountant(), NEC_2026).then(() => null, (e: unknown) => e);
    expect(refused).toMatchObject({ code: 'TAX1099_ALREADY_SUBMITTED' });
    const details = (refused as { details: Record<string, any> }).details;
    expect(details['vendorCount']).toBe(2);
    expect(details['overlapCount']).toBe(1);
    expect(details['overlapVendors']).toEqual(['Jane Contractor']);
  });

  it('preview tells what would be sent and what was filed before, and sends nothing', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const before = await tax1099.previewSubmission(tenantId, accountant(), NEC_2026);
    expect(before).toMatchObject({ environment: 'sandbox', vendorCount: 1, overlapCount: 0, priorFilings: [], skipped: [] });
    expect(before.totalAmount).toBeCloseTo(2400, 2);

    const first = await tax1099.submitFilings(tenantId, accountant(), NEC_2026);
    const after = await tax1099.previewSubmission(tenantId, accountant(), NEC_2026);
    expect(after.overlapCount).toBe(1);
    expect(after.priorFilings.map((f) => f.id)).toEqual([first.filingId]);
    expect(client.submitForms).toHaveBeenCalledTimes(1);
    expect(await filingRows()).toHaveLength(1);

    // A year with nothing to file is an empty preview, not an error.
    await expect(tax1099.previewSubmission(tenantId, accountant(), { taxYear: 2024, formType: '1099-NEC' }))
      .resolves.toMatchObject({ vendorCount: 0, overlapCount: 0 });
    // Same permission as the submit.
    await expect(tax1099.previewSubmission(tenantId, { userId: randomUUID(), userRole: 'bookkeeper', isSuperAdmin: false }, NEC_2026))
      .rejects.toMatchObject({ statusCode: 403, code: 'TAX1099_SUBMIT_FORBIDDEN' });
  });

  it('two submissions at the same moment: one files, the other is refused', async () => {
    await configureIntegration();
    await seedVendor('Jane Contractor', '2400');
    const results = await Promise.allSettled([
      tax1099.submitFilings(tenantId, accountant(), NEC_2026),
      tax1099.submitFilings(tenantId, accountant(), NEC_2026),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'TAX1099_ALREADY_SUBMITTED' });
    expect(client.submitForms).toHaveBeenCalledTimes(1);
    expect(await filingRows()).toHaveLength(1);
  });
});
