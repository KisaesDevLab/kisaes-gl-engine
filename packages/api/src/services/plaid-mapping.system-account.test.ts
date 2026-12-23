// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A bank feed must not be mapped into a system account.
//
// The detail-type check that already existed was not enough. Payments Clearing
// is seeded as other_current_asset, but on two tenants it had drifted to
// 'bank', which made it look like an ordinary bank account in the picker — and
// a live client feed was wired to it. cash_on_hand is the one system role that
// IS the right destination, and 14 healthy connections use it, so the rule has
// to permit exactly that one.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  tenants, companies, accounts, users, userTenantAccess, auditLog,
  plaidItems, plaidAccounts, plaidAccountMappings,
} from '../db/schema/index.js';
import { assignAccountToCompany, remapAccount, toggleSync } from './plaid-mapping.service.js';

let tenantId = '';
let userId = '';
let companyId = '';
let plaidAcctId = '';
let plaidItemRowId = '';

const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

async function mkAccount(name: string, detailType: string, systemTag: string | null) {
  const [a] = await db.insert(accounts).values({
    tenantId, companyId, name, accountType: 'asset', detailType,
    isSystem: systemTag !== null, systemTag,
  }).returning();
  return a!.id;
}

beforeEach(async () => {
  const [t] = await db.insert(tenants).values({ name: 'Sys Map', slug: 'sm-' + suffix() }).returning();
  tenantId = t!.id;
  const [u] = await db.insert(users).values({
    tenantId, email: `sm-${suffix()}@example.com`, passwordHash: 'x', displayName: 'SM',
  }).returning();
  userId = u!.id;
  await db.insert(userTenantAccess).values({ userId, tenantId, role: 'owner' });
  const [c] = await db.insert(companies).values({ tenantId, businessName: 'SM Co' }).returning();
  companyId = c!.id;

  const [item] = await db.insert(plaidItems).values({
    plaidItemId: 'item-' + suffix(), plaidInstitutionId: 'ins_x',
    institutionName: 'Test Bank', accessTokenEncrypted: 'x', createdBy: userId,
  }).returning();
  plaidItemRowId = item!.id;
  const [acct] = await db.insert(plaidAccounts).values({
    plaidItemId: item!.id, plaidAccountId: 'acct-' + suffix(),
    name: 'CHECKING', accountType: 'depository', accountSubtype: 'checking', mask: '1234',
  }).returning();
  plaidAcctId = acct!.id;
});

afterEach(async () => {
  if (!tenantId) return;
  await db.delete(plaidAccountMappings).where(eq(plaidAccountMappings.tenantId, tenantId));
  await db.delete(plaidAccounts).where(eq(plaidAccounts.plaidItemId, plaidItemRowId));
  await db.delete(plaidItems).where(eq(plaidItems.id, plaidItemRowId));
  await db.delete(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId));
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(accounts).where(eq(accounts.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(users).where(eq(users.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  tenantId = '';
});

describe('assignAccountToCompany — system account guard', () => {
  it('refuses Payments Clearing even when its detail_type says bank', async () => {
    // Exactly the drifted shape found on two production tenants.
    const clearing = await mkAccount('Payments Clearing', 'bank', 'payments_clearing');
    await expect(
      assignAccountToCompany(plaidAcctId, tenantId, clearing, null, userId),
    ).rejects.toThrow(/system account/i);
  });

  it('refuses the suspense account', async () => {
    const suspense = await mkAccount('Uncategorized', 'other_current_asset', 'suspense');
    await expect(
      assignAccountToCompany(plaidAcctId, tenantId, suspense, null, userId),
    ).rejects.toThrow(/system account/i);
  });

  it('allows the real bank account, which carries cash_on_hand', async () => {
    const cash = await mkAccount('Cash - Checking', 'bank', 'cash_on_hand');
    const result = await assignAccountToCompany(plaidAcctId, tenantId, cash, null, userId);
    expect(result).toBeTruthy();

    const [mapping] = await db.select().from(plaidAccountMappings)
      .where(eq(plaidAccountMappings.tenantId, tenantId));
    expect(mapping!.mappedAccountId).toBe(cash);
  });

  it('allows an ordinary untagged bank account', async () => {
    const plain = await mkAccount('Operating Checking', 'bank', null);
    const result = await assignAccountToCompany(plaidAcctId, tenantId, plain, null, userId);
    expect(result).toBeTruthy();
  });
});

// "This bank account is already assigned to a company. Unmap it first." was
// the whole message, and a user looking at an empty ledger account read it as
// plainly wrong — the thing already assigned is the BANK account. When the
// mapping belonged to another tenant the instruction was impossible to follow
// as well, since there was nothing here to unmap.
describe('assignAccountToCompany — already-mapped message', () => {
  it('names the account the bank already feeds', async () => {
    const first = await mkAccount('Cash - Checking', 'bank', 'cash_on_hand');
    await assignAccountToCompany(plaidAcctId, tenantId, first, null, userId);

    const second = await mkAccount('Second Checking', 'bank', null);
    await expect(
      assignAccountToCompany(plaidAcctId, tenantId, second, null, userId),
    ).rejects.toThrow(/already feeds "Cash - Checking"/);
  });

  it('sends a non-super-admin to the Plaid monitor for a shared connection', async () => {
    // A mapping owned by another tenant is caught by the share guard EARLIER
    // in this function, which is the better message of the two because it says
    // where to go. The branch below it only ever runs for a super-admin, who
    // skips that guard. Asserted so nobody "simplifies" the earlier guard away
    // and silently changes what a normal user sees.
    const [otherTenant] = await db.insert(tenants).values({
      name: 'Other Client', slug: 'oc-' + suffix(),
    }).returning();
    const [otherCompany] = await db.insert(companies).values({
      tenantId: otherTenant!.id, businessName: 'OC',
    }).returning();
    const [otherAcct] = await db.insert(accounts).values({
      tenantId: otherTenant!.id, companyId: otherCompany!.id,
      name: 'Their Checking', accountType: 'asset', detailType: 'bank',
    }).returning();
    await db.insert(plaidAccountMappings).values({
      plaidAccountId: plaidAcctId,
      tenantId: otherTenant!.id,
      mappedAccountId: otherAcct!.id,
      mappedBy: userId,
    });

    const mine = await mkAccount('Cash - Checking', 'bank', 'cash_on_hand');
    await expect(
      assignAccountToCompany(plaidAcctId, tenantId, mine, null, userId),
    ).rejects.toThrow(/shared with another client/);
    // Never names whose.
    await expect(
      assignAccountToCompany(plaidAcctId, tenantId, mine, null, userId),
    ).rejects.not.toThrow(/Their Checking|Other Client/);

    await db.delete(plaidAccountMappings).where(eq(plaidAccountMappings.tenantId, otherTenant!.id));
    await db.delete(accounts).where(eq(accounts.tenantId, otherTenant!.id));
    await db.delete(companies).where(eq(companies.tenantId, otherTenant!.id));
    await db.delete(tenants).where(eq(tenants.id, otherTenant!.id));
  });
});

// Change account (remap) used to unmap and then map again: a refused target
// left the bank account unmapped, and every change dropped the start date and
// un-paused the feed (training pass 0.9.247).
describe('remapAccount: checks first, then changes the mapping in place', () => {
  const mappingRow = async () => (await db.query.plaidAccountMappings.findFirst({
    where: eq(plaidAccountMappings.plaidAccountId, plaidAcctId),
  })) ?? null;

  it('keeps the start date and the paused state, and writes an audit row', async () => {
    const first = await mkAccount('Operating', 'bank', null);
    const second = await mkAccount('Second Checking', 'bank', null);
    const created = await assignAccountToCompany(plaidAcctId, tenantId, first, '2026-03-01', userId);
    await toggleSync(plaidAcctId, tenantId, false);

    const result = await remapAccount(plaidAcctId, tenantId, second, userId);
    expect(result.id).toBe(created!.id);
    const row = await mappingRow();
    expect(row!.id).toBe(created!.id);
    expect(row!.mappedAccountId).toBe(second);
    expect(String(row!.syncStartDate)).toBe('2026-03-01');
    expect(row!.isSyncEnabled).toBe(false);

    const audits = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantId));
    const audit = audits.find((a) => a.entityType === 'plaid_account_mapping' && a.entityId === created!.id);
    expect(audit).toBeTruthy();
    expect(audit!.action).toBe('update');
    expect(audit!.userId).toBe(userId);
  });

  it('a refused target leaves the mapping, its start date and its pause as they were', async () => {
    const first = await mkAccount('Operating', 'bank', null);
    const clearing = await mkAccount('Payments Clearing', 'bank', 'payments_clearing');
    const expense = await mkAccount('Not A Bank', 'office_supplies', null);
    await assignAccountToCompany(plaidAcctId, tenantId, first, '2026-03-01', userId);
    await toggleSync(plaidAcctId, tenantId, false);
    const before = await mappingRow();

    await expect(remapAccount(plaidAcctId, tenantId, clearing, userId)).rejects.toMatchObject({ code: 'SYSTEM_ACCOUNT_NOT_FEEDABLE' });
    await expect(remapAccount(plaidAcctId, tenantId, expense, userId)).rejects.toThrow(/Only bank, credit card/);
    await expect(remapAccount(plaidAcctId, tenantId, '00000000-0000-4000-8000-000000000000', userId)).rejects.toThrow(/Chart of Accounts entry not found/);

    expect(await mappingRow()).toEqual(before);
  });

  it('refuses a ledger account that already takes another feed, and changes nothing', async () => {
    const first = await mkAccount('Operating', 'bank', null);
    const taken = await mkAccount('Taken Checking', 'bank', null);
    const [other] = await db.insert(plaidAccounts).values({
      plaidItemId: plaidItemRowId, plaidAccountId: 'acct-' + suffix(),
      name: 'SAVINGS', accountType: 'depository', accountSubtype: 'savings', mask: '9999',
    }).returning();
    await assignAccountToCompany(plaidAcctId, tenantId, first, '2026-03-01', userId);
    await assignAccountToCompany(other!.id, tenantId, taken, null, userId);
    const before = await mappingRow();

    await expect(remapAccount(plaidAcctId, tenantId, taken, userId)).rejects.toThrow(/already linked to another Plaid account/);
    expect(await mappingRow()).toEqual(before);
  });

  it('an account that is not mapped is not found', async () => {
    const first = await mkAccount('Operating', 'bank', null);
    await expect(remapAccount(plaidAcctId, tenantId, first, userId)).rejects.toThrow(/Mapping not found/);
    expect(await mappingRow()).toBeNull();
  });
});
