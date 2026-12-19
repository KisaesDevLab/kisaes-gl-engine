// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Merged accounts are refused (account-merge-guard-v1, U-356). The merge sets
// accounts.merged_into_id; a form opened before the merge (another
// workstation) that saves the merged-away account afterwards gets 409
// ACCOUNT_MERGED naming the kept account: journal entries, edits, bills,
// invoices, conditional (bank) rules, contact and item defaults, templates.
// A merged account can not be made active again; an inactive account that was
// never merged behaves as before.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, companies, conditionalRules } from '../db/schema/index.js';
import { accountsRouter } from '../routes/accounts.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import * as authService from './auth.service.js';
import * as ledger from './ledger.service.js';
import * as accountsService from './accounts.service.js';
import * as billService from './bill.service.js';
import * as invoiceService from './invoice.service.js';
import * as contactsService from './contacts.service.js';
import * as itemsService from './items.service.js';
import * as rulesService from './conditional-rules.service.js';
import * as jeTemplates from './je-templates.service.js';
import { mergeAccounts } from './account-merge.service.js';

const tenantIds: string[] = [];
const suffix = () => Date.now() + '-' + Math.random().toString(36).slice(2, 6);

async function cleanTenant(tid: string) {
  const tables = (await db.execute(sql`
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND c.table_name NOT IN ('tenants', 'users')`)).rows as Array<{ table_name: string }>;
  let left = tables.map((t) => t.table_name);
  for (let pass = 0; pass < 6 && left.length > 0; pass++) {
    const failed: string[] = [];
    for (const t of left) {
      try { await db.execute(sql`DELETE FROM ${sql.identifier(t)} WHERE tenant_id = ${tid}`); } catch { failed.push(t); }
    }
    left = failed;
  }
  try {
    await db.execute(sql`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ${tid})`);
    await db.execute(sql`DELETE FROM users WHERE tenant_id = ${tid}`);
    await db.execute(sql`DELETE FROM tenants WHERE id = ${tid}`);
  } catch { /* left for the database reset */ }
}

interface Setup {
  tenantId: string; userId: string; token: string; companyId: string;
  bankId: string; keep: typeof accounts.$inferSelect; dup: string; keepIncome: string; dupIncome: string; other: string;
}

let n = 0;
async function newAccount(tenantId: string, companyId: string | null, name: string, accountType: string, detailType: string | null) {
  n++;
  const [a] = await db.insert(accounts).values({
    tenantId, companyId, name: `${name} ${suffix()}`, accountType, detailType,
    accountNumber: String(60000 + (Date.now() % 9000) + n),
  }).returning();
  return a!;
}

async function setup(): Promise<Setup> {
  const reg = await authService.register({
    email: `merge-guard-${suffix()}@example.com`, password: 'password123',
    displayName: 'Owner', companyName: `Merge Guard ${suffix()}`,
  });
  const tenantId = reg.user.tenantId;
  tenantIds.push(tenantId);
  const [company] = await db.select().from(companies).where(eq(companies.tenantId, tenantId)).limit(1);
  const bank = await db.query.accounts.findFirst({ where: and(eq(accounts.tenantId, tenantId), eq(accounts.detailType, 'bank')) });
  const co = bank!.companyId;
  const keep = await newAccount(tenantId, co, 'Other Current Assets', 'expense', 'office_expenses');
  const dup = await newAccount(tenantId, co, 'Supplies (dup)', 'expense', 'office_expenses');
  const other = await newAccount(tenantId, co, 'Rent', 'expense', 'rent_or_lease');
  const keepIncome = await newAccount(tenantId, co, 'Sales', 'revenue', null);
  const dupIncome = await newAccount(tenantId, co, 'Sales (dup)', 'revenue', null);
  return {
    tenantId, userId: reg.user.id, token: reg.tokens.accessToken, companyId: company!.id, bankId: bank!.id,
    keep, dup: dup.id, keepIncome: keepIncome.id, dupIncome: dupIncome.id, other: other.id,
  };
}

function je(s: Setup, debitAccount: string, amount = '25.00') {
  return ledger.postTransaction(s.tenantId, {
    txnType: 'journal_entry', txnDate: '2026-03-02', memo: 'merge guard',
    lines: [{ accountId: debitAccount, debit: amount, credit: '0' }, { accountId: s.bankId, debit: '0', credit: amount }],
  } as Parameters<typeof ledger.postTransaction>[1], s.userId, s.companyId);
}

async function account(id: string) {
  return (await db.query.accounts.findFirst({ where: eq(accounts.id, id) }))!;
}

/** The thrown error is 409 ACCOUNT_MERGED and names `merged` and the kept account. */
async function expectMerged(p: Promise<unknown>, merged: string, keep: { id: string; accountNumber: string | null; name: string }) {
  const err = await p.then(() => null, (e: unknown) => e) as { statusCode?: number; code?: string; details?: Record<string, unknown>; message?: string } | null;
  expect(err, 'expected 409 ACCOUNT_MERGED').not.toBeNull();
  expect(err!.statusCode).toBe(409);
  expect(err!.code).toBe('ACCOUNT_MERGED');
  expect(err!.details).toEqual({ accountId: merged, mergedInto: { id: keep.id, accountNumber: keep.accountNumber, name: keep.name } });
  expect(err!.message).toContain(keep.name);
}

let s: Setup;

beforeEach(async () => {
  s = await setup();
});

afterEach(async () => {
  while (tenantIds.length) await cleanTenant(tenantIds.pop()!);
});

describe('account merge records the kept account (account-merge-guard-v1)', () => {
  it('sets merged_into_id on the source with isActive false; other accounts stay null', async () => {
    await je(s, s.dup);
    await mergeAccounts(s.tenantId, s.dup, s.keep.id, { userId: s.userId, companyId: s.companyId });
    const src = await account(s.dup);
    expect(src.mergedIntoId).toBe(s.keep.id);
    expect(src.isActive).toBe(false);
    expect((await account(s.keep.id)).mergedIntoId).toBeNull();
    expect((await account(s.other)).mergedIntoId).toBeNull();
  });

  it('an account merged into one that is merged later names the latest kept account', async () => {
    await mergeAccounts(s.tenantId, s.dup, s.other, { userId: s.userId, companyId: s.companyId });
    expect((await account(s.dup)).mergedIntoId).toBe(s.other);
    await mergeAccounts(s.tenantId, s.other, s.keep.id, { userId: s.userId, companyId: s.companyId });
    expect((await account(s.dup)).mergedIntoId).toBe(s.keep.id);
    expect((await account(s.other)).mergedIntoId).toBe(s.keep.id);
    await expectMerged(je(s, s.dup), s.dup, s.keep);
  });
});

describe('posting to a merged account is 409 ACCOUNT_MERGED', () => {
  beforeEach(async () => {
    await mergeAccounts(s.tenantId, s.dup, s.keep.id, { userId: s.userId, companyId: s.companyId });
    await mergeAccounts(s.tenantId, s.dupIncome, s.keepIncome, { userId: s.userId, companyId: s.companyId });
  });

  it('a journal entry', async () => {
    await expectMerged(je(s, s.dup), s.dup, s.keep);
    // Nothing was written: the merged account still has no lines and a zero balance.
    const lines = await db.execute(sql`SELECT count(*)::int AS n FROM journal_lines WHERE account_id = ${s.dup}`);
    expect(Number((lines.rows[0] as { n: number }).n)).toBe(0);
    expect(Number((await account(s.dup)).balance)).toBe(0);
    // The kept account takes the same entry.
    await expect(je(s, s.keep.id)).resolves.toBeTruthy();
  });

  it('an edit of an entry opened before the merge (its lines moved to the kept account)', async () => {
    const fresh = await newAccount(s.tenantId, s.keep.companyId, 'Fresh', 'expense', 'office_expenses');
    const txn = await je(s, fresh.id);
    await mergeAccounts(s.tenantId, fresh.id, s.keep.id, { userId: s.userId, companyId: s.companyId });
    // The workstation still shows the old account and saves the entry with it.
    await expectMerged(ledger.updateTransaction(s.tenantId, txn.id, {
      txnType: 'journal_entry', txnDate: '2026-03-02', memo: 'edited',
      lines: [{ accountId: fresh.id, debit: '30.00', credit: '0' }, { accountId: s.bankId, debit: '0', credit: '30.00' }],
    } as Parameters<typeof ledger.updateTransaction>[2], s.userId, s.companyId), fresh.id, s.keep);
  });

  it('a bill line', async () => {
    const vendor = await contactsService.create(s.tenantId, { displayName: `Vendor ${suffix()}`, contactType: 'vendor' } as never, s.userId, s.companyId);
    await expectMerged(billService.createBill(s.tenantId, {
      contactId: vendor.id, txnDate: '2026-03-02', lines: [{ accountId: s.dup, amount: '40.00' }],
    } as never, s.userId, s.companyId), s.dup, s.keep);
  });

  it('an invoice line', async () => {
    const customer = await contactsService.create(s.tenantId, { displayName: `Customer ${suffix()}`, contactType: 'customer' } as never, s.userId, s.companyId);
    const keepIncome = await account(s.keepIncome);
    await expectMerged(invoiceService.createInvoice(s.tenantId, {
      contactId: customer.id, txnDate: '2026-03-02',
      lines: [{ accountId: s.dupIncome, description: 'Work', quantity: '1', unitPrice: '50.00', isTaxable: false }],
    } as never, s.userId, s.companyId), s.dupIncome, { id: keepIncome.id, accountNumber: keepIncome.accountNumber, name: keepIncome.name });
  });
});

describe('saving a reference to a merged account is 409 ACCOUNT_MERGED', () => {
  beforeEach(async () => {
    await mergeAccounts(s.tenantId, s.dup, s.keep.id, { userId: s.userId, companyId: s.companyId });
  });

  const ctx = () => ({ scope: 'tenant_user' as const, currentUserId: s.userId, firmId: null });
  const leaf = { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'office' };

  it('a bank rule (conditional rule) create and update', async () => {
    await expectMerged(rulesService.create(s.tenantId, {
      name: 'Office', conditions: leaf, actions: [{ type: 'set_account', accountId: s.dup }],
    } as never, ctx(), s.userId), s.dup, s.keep);
    const rule = await rulesService.create(s.tenantId, {
      name: 'Office ok', conditions: leaf, actions: [{ type: 'set_account', accountId: s.other }],
    } as never, ctx(), s.userId);
    await expectMerged(rulesService.update(s.tenantId, rule.id, {
      actions: [{ type: 'set_account', accountId: s.dup }],
    } as never, { userId: s.userId }), s.dup, s.keep);
    // The stored rule is unchanged; other edits still save.
    const [row] = await db.select().from(conditionalRules).where(eq(conditionalRules.id, rule.id));
    expect(JSON.stringify(row!.actions)).toContain(s.other);
    await expect(rulesService.update(s.tenantId, rule.id, { name: 'Renamed' } as never, { userId: s.userId })).resolves.toBeTruthy();
  });

  it('a contact default expense account and an item account', async () => {
    await expectMerged(contactsService.create(s.tenantId, {
      displayName: `Vendor ${suffix()}`, contactType: 'vendor', defaultExpenseAccountId: s.dup,
    } as never, s.userId, s.companyId), s.dup, s.keep);
    const vendor = await contactsService.create(s.tenantId, { displayName: `Vendor ${suffix()}`, contactType: 'vendor' } as never, s.userId, s.companyId);
    await expectMerged(contactsService.update(s.tenantId, vendor.id, { defaultExpenseAccountId: s.dup } as never, s.userId, s.companyId), s.dup, s.keep);
    await expectMerged(itemsService.create(s.tenantId, {
      name: `Service ${suffix()}`, itemType: 'service', unitPrice: '10.00', expenseAccountId: s.dup,
    } as never, s.userId, s.companyId), s.dup, s.keep);
  });

  it('a journal template line and a new parent account', async () => {
    const tpl = await jeTemplates.createTemplate(s.tenantId, { name: `Tpl ${suffix()}` } as never, s.userId, s.companyId);
    await expectMerged(jeTemplates.replaceTemplateLines(s.tenantId, tpl.id, [
      { label: 'Supplies', accountId: s.dup, normalSide: 'debit', sortOrder: 0, isRequired: false, isActive: true },
    ] as never, s.userId), s.dup, s.keep);
    await expectMerged(accountsService.create(s.tenantId, {
      name: `Child ${suffix()}`, accountType: 'expense', parentId: s.dup,
    } as never, s.userId), s.dup, s.keep);
  });
});

describe('reactivation and unmerged inactive accounts', () => {
  it('making a merged account active is 409 ACCOUNT_MERGED; renaming it is allowed', async () => {
    await mergeAccounts(s.tenantId, s.dup, s.keep.id, { userId: s.userId, companyId: s.companyId });
    await expectMerged(accountsService.update(s.tenantId, s.dup, { isActive: true } as never, s.userId, s.companyId), s.dup, s.keep);
    expect((await account(s.dup)).isActive).toBe(false);
    const renamed = await accountsService.update(s.tenantId, s.dup, { name: `Old supplies ${suffix()}` } as never, s.userId, s.companyId);
    expect(renamed.mergedIntoId).toBe(s.keep.id);
    expect(renamed.isActive).toBe(false);
    // The marker can not be cleared or set by a caller.
    await accountsService.update(s.tenantId, s.dup, { mergedIntoId: null } as never, s.userId, s.companyId);
    expect((await account(s.dup)).mergedIntoId).toBe(s.keep.id);
    await accountsService.update(s.tenantId, s.other, { mergedIntoId: s.keep.id } as never, s.userId, s.companyId);
    expect((await account(s.other)).mergedIntoId).toBeNull();
  });

  it('an inactive account that was never merged keeps its behaviour: it posts and can be made active', async () => {
    await accountsService.update(s.tenantId, s.other, { isActive: false } as never, s.userId, s.companyId);
    expect((await account(s.other)).isActive).toBe(false);
    await expect(je(s, s.other)).resolves.toBeTruthy();
    const back = await accountsService.update(s.tenantId, s.other, { isActive: true } as never, s.userId, s.companyId);
    expect(back.isActive).toBe(true);
    expect(back.mergedIntoId).toBeNull();
  });
});

describe('the 409 body over HTTP', () => {
  let server: Server | null = null;
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  });

  it('PUT /accounts/:id {isActive: true} on a merged account: error.code ACCOUNT_MERGED with details.mergedInto', async () => {
    await mergeAccounts(s.tenantId, s.dup, s.keep.id, { userId: s.userId, companyId: s.companyId });
    const app = express();
    app.use(express.json());
    app.use('/api/v1/accounts', accountsRouter);
    app.use(errorHandler);
    server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    const res = await new Promise<{ status: number; json: any }>((resolve, reject) => {
      const data = Buffer.from(JSON.stringify({ isActive: true }));
      const req = http.request({
        hostname: '127.0.0.1', port, path: `/api/v1/accounts/${s.dup}`, method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(data.length), Authorization: `Bearer ${s.token}` },
      }, (r) => {
        const chunks: Buffer[] = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('ACCOUNT_MERGED');
    expect(res.json.error.details).toEqual({
      accountId: s.dup, mergedInto: { id: s.keep.id, accountNumber: s.keep.accountNumber, name: s.keep.name },
    });
    expect(res.json.error.message).toBe(`This account was merged into ${s.keep.accountNumber} ${s.keep.name}. Choose that account instead.`);
  });
});
