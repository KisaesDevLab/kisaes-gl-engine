// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// Ids in a request body that belong to another client (tenant), or to a
// sibling company where the feature is per company, are refused, and a row
// stored before the check cannot show the other client's names.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import { and, eq, sql } from 'drizzle-orm';
import { PayrollLineType } from '@kis-books/shared';
import { db } from '../db/index.js';
import {
  accounts, accrualSchedules, bankConnections, bankFeedItems, companies, conditionalRules, contacts, firms, firmUsers,
  fsCashFlowOverrides, journalLines, payrollAccountMapping, payrollDescriptionAccountMap, payrollImportRows,
  payrollImportSessions, portalQuestions, tags, tbGroupingAccounts, tenantFeatureFlags, tenantFirmAssignments, tenants,
  transactions, users,
} from '../db/schema/index.js';
import { errorHandler } from '../middleware/error-handler.js';
import { payrollImportRouter } from './payroll-import.routes.js';
import { practiceAccrualsRouter } from './practice-accruals.routes.js';
import { conditionalRulesRouter } from './conditional-rules.routes.js';
import { portalQuestionsRouter } from './portal-questions.routes.js';
import { tbRouter } from './tb.routes.js';
import * as applyService from '../services/conditional-rules-apply.service.js';
import * as bankFeedService from '../services/bank-feed.service.js';

const FOREIGN = 'Foreign Secret';

interface Books { tenantId: string; companyA: string; companyB: string; userId: string; token: string }
interface Row { [key: string]: unknown }
interface Res { status: number; json: Row; text: string }

let server: Server | null = null;
let port = 0;
let mine: Books;
let other: Books;
/** Accounts: own company A, own company B, shared, and another client's. */
const acct = { a: '', a2: '', b: '', shared: '', foreign: '' };
let foreignVendor = '';
let foreignTag = '';
let ownVendor = '';
let ownTag = '';
let firmId = '00000000-0000-0000-0000-000000000000';

function call(method: string, path: string, body?: unknown, company = mine.companyA): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({
      hostname: '127.0.0.1', port, path: `/api/v1${path}`, method,
      headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${mine.token}`, 'X-Company-Id': company,
        ...(data ? { 'Content-Length': String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: Row = {};
        try { json = text ? JSON.parse(text) as Row : {}; } catch { json = {}; }
        resolve({ status: res.statusCode ?? 0, json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const uniq = () => crypto.randomUUID().slice(0, 8);

async function mkBooks(label: string): Promise<Books> {
  const [t] = await db.insert(tenants).values({ name: label, slug: `${label}-${uniq()}` }).returning();
  const tenantId = t!.id;
  for (const flagKey of ['ACCRUALS_V1', 'TRIAL_BALANCE_V1', 'CONDITIONAL_RULES_V1', 'RULES_TIERED_V1', 'CLIENT_PORTAL_V1', 'FINANCIAL_STATEMENTS_V1']) {
    await db.insert(tenantFeatureFlags).values({ tenantId, flagKey, enabled: true }).onConflictDoNothing();
  }
  const [a] = await db.insert(companies).values({ tenantId, businessName: `${label} A` }).returning();
  const [b] = await db.insert(companies).values({ tenantId, businessName: `${label} B` }).returning();
  const [u] = await db.insert(users).values({
    tenantId, email: `${label}-${uniq()}@example.com`, passwordHash: 'x', role: 'owner', displayName: 'Owner',
  }).returning();
  const token = jwt.sign({ userId: u!.id, tenantId, role: 'owner', isSuperAdmin: false }, process.env['JWT_SECRET']!, { expiresIn: '10m' });
  return { tenantId, companyA: a!.id, companyB: b!.id, userId: u!.id, token };
}

async function mkAccount(tenantId: string, companyId: string | null, name: string, accountType: string, accountNumber: string) {
  const [r] = await db.insert(accounts).values({ tenantId, companyId, name, accountType, accountNumber, balance: '0' }).returning();
  return r!.id;
}

async function mkTxn(books: Books, companyId: string | null) {
  const [r] = await db.insert(transactions).values({
    tenantId: books.tenantId, companyId, txnType: 'expense', txnDate: '2026-05-01', status: 'posted', total: '10.0000',
  }).returning();
  return r!.id;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/payroll-import', payrollImportRouter);
  app.use('/api/v1/practice/accruals', practiceAccrualsRouter);
  app.use('/api/v1/practice/conditional-rules', conditionalRulesRouter);
  app.use('/api/v1/practice/portal/questions', portalQuestionsRouter);
  app.use('/api/v1/tb', tbRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, () => { port = (server!.address() as AddressInfo).port; resolve(); }); });

  mine = await mkBooks('xt-mine');
  other = await mkBooks('xt-other');
  acct.a = await mkAccount(mine.tenantId, mine.companyA, 'Wages A', 'expense', '6000');
  acct.a2 = await mkAccount(mine.tenantId, mine.companyA, 'Prepaid A', 'asset', '1400');
  acct.b = await mkAccount(mine.tenantId, mine.companyB, 'Sibling B', 'expense', '6001');
  acct.shared = await mkAccount(mine.tenantId, null, 'Shared', 'expense', '6900');
  acct.foreign = await mkAccount(other.tenantId, other.companyA, `${FOREIGN} Account`, 'expense', '6000');
  const [fv] = await db.insert(contacts).values({ tenantId: other.tenantId, displayName: `${FOREIGN} Vendor`, contactType: 'vendor' }).returning();
  foreignVendor = fv!.id;
  const [ov] = await db.insert(contacts).values({ tenantId: mine.tenantId, displayName: 'Own Vendor', contactType: 'vendor' }).returning();
  ownVendor = ov!.id;
  const [ft] = await db.insert(tags).values({ tenantId: other.tenantId, name: `${FOREIGN} Tag` }).returning();
  foreignTag = ft!.id;
  const [ot] = await db.insert(tags).values({ tenantId: mine.tenantId, name: 'Own Tag' }).returning();
  ownTag = ot!.id;
  // A firm that manages this client only (the other client is a stranger to it).
  const [f] = await db.insert(firms).values({ name: 'XT Firm', slug: `xt-firm-${uniq()}` }).returning();
  firmId = f!.id;
  await db.insert(firmUsers).values({ firmId, userId: mine.userId, firmRole: 'firm_admin' });
  await db.insert(tenantFirmAssignments).values({ tenantId: mine.tenantId, firmId });
});

afterAll(async () => {
  const tids = [mine, other].filter(Boolean).map((b) => b.tenantId);
  for (const t of tids) {
    await db.execute(sql`DELETE FROM payroll_import_rows WHERE session_id IN (SELECT id FROM payroll_import_sessions WHERE tenant_id = ${t})`);
    for (const tbl of ['conditional_rule_audit', 'transaction_classification_state', 'bank_feed_items', 'bank_connections', 'portal_questions',
      'payroll_account_mapping', 'payroll_description_account_map', 'payroll_import_sessions', 'accrual_entries', 'accrual_schedules',
      'fs_cash_flow_overrides', 'tb_grouping_accounts', 'tb_groupings', 'tb_tickmark_applications', 'tb_notes', 'tb_tickmarks',
      'journal_lines', 'transactions', 'conditional_rules', 'tenant_firm_assignments', 'gl_version_stamps', 'audit_log', 'tags', 'contacts',
      'accounts', 'tenant_feature_flags']) {
      await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${t}`);
    }
  }
  await db.delete(conditionalRules).where(eq(conditionalRules.ownerFirmId, firmId));
  await db.delete(firmUsers).where(eq(firmUsers.firmId, firmId));
  await db.delete(firms).where(eq(firms.id, firmId));
  for (const t of tids) {
    for (const tbl of ['users', 'companies']) await db.execute(sql`DELETE FROM ${sql.identifier(tbl)} WHERE tenant_id = ${t}`);
    await db.delete(tenants).where(eq(tenants.id, t));
  }
  await new Promise<void>((r) => server ? server.close(() => r()) : r());
});

describe('payroll import account ids', () => {
  const mappingsPath = () => `/payroll-import/account-mappings/${mine.companyA}`;

  it('account mappings refuse another client\'s account and save nothing', async () => {
    const r = await call('PUT', mappingsPath(), { mappings: { [PayrollLineType.GROSS_WAGES_EXPENSE]: acct.a, [PayrollLineType.FIT_PAYABLE]: acct.foreign } });
    expect(r.status).toBe(400);
    expect(r.text).not.toContain(FOREIGN);
    const rows = await db.select().from(payrollAccountMapping).where(eq(payrollAccountMapping.tenantId, mine.tenantId));
    expect(rows).toHaveLength(0);
    expect((await call('PUT', mappingsPath(), { mappings: { [PayrollLineType.GROSS_WAGES_EXPENSE]: acct.a } })).status).toBe(200);
  });

  it('a mapping stored before the check shows no name and does not block saving the page again', async () => {
    await db.insert(payrollAccountMapping).values({ tenantId: mine.tenantId, companyId: mine.companyA, lineType: PayrollLineType.SIT_PAYABLE, accountId: acct.foreign });
    const read = await call('GET', mappingsPath());
    expect(read.status).toBe(200);
    expect(read.text).not.toContain(FOREIGN);
    const mappings = read.json['mappings'] as Array<{ lineType: string; accountId: string }>;
    expect(mappings.map((m) => m.lineType)).toEqual([PayrollLineType.GROSS_WAGES_EXPENSE]);
    const again = await call('PUT', mappingsPath(), { mappings: Object.fromEntries(mappings.map((m) => [m.lineType, m.accountId])) });
    expect(again.status).toBe(200);
  });

  it('the entry preview shows no name from a stored or an overriding foreign account', async () => {
    const [s] = await db.insert(payrollImportSessions).values({
      tenantId: mine.tenantId, companyId: mine.companyA, importMode: 'employee_level', originalFilename: 'p.csv',
      fileHash: uniq().padEnd(20, '0'), status: 'validated', checkDate: '2026-06-15',
    }).returning();
    await db.insert(payrollImportRows).values({
      sessionId: s!.id, rowNumber: 1, rawData: {}, validationStatus: 'valid',
      mappedData: { check_date: '2026-06-15', gross_pay: '100.00', state_income_tax: '10.00', federal_income_tax: '10.00', net_pay: '80.00' },
    });
    const r = await call('POST', `/payroll-import/sessions/${s!.id}/generate-je`, {
      accountMappings: { [PayrollLineType.GROSS_WAGES_EXPENSE]: acct.foreign },
    });
    expect(r.text).not.toContain(FOREIGN);
    expect(r.text).not.toContain(acct.foreign);
  });

  it('description map refuses a foreign account; a stored one reads as not mapped', async () => {
    const [s] = await db.insert(payrollImportSessions).values({
      tenantId: mine.tenantId, companyId: mine.companyA, importMode: 'prebuilt_je', originalFilename: 'gl.csv',
      fileHash: uniq().padEnd(20, '0'), status: 'uploaded', metadata: { detectedProvider: 'payroll_relief_gl' },
    }).returning();
    await db.insert(payrollImportRows).values([
      { sessionId: s!.id, rowNumber: 1, rawData: { Date: '06/15/2026', Description: 'Zebra line', Debit: '100.00', Credit: '' } },
      { sessionId: s!.id, rowNumber: 2, rawData: { Date: '06/15/2026', Description: 'Yak line', Debit: '', Credit: '100.00' } },
    ]);
    const path = `/payroll-import/sessions/${s!.id}/description-map`;
    const bad = await call('PUT', path, { providerKey: 'payroll_relief_gl', mappings: [{ sourceDescription: 'Zebra line', accountId: acct.foreign }] });
    expect(bad.status).toBe(400);
    expect(await db.select().from(payrollDescriptionAccountMap).where(eq(payrollDescriptionAccountMap.tenantId, mine.tenantId))).toHaveLength(0);

    await db.insert(payrollDescriptionAccountMap).values({
      tenantId: mine.tenantId, companyId: mine.companyA, providerKey: 'payroll_relief_gl', sourceDescription: 'Zebra line', accountId: acct.foreign,
    });
    const read = await call('GET', path);
    expect(read.status).toBe(200);
    expect(read.text).not.toContain(FOREIGN);
    expect(read.text).not.toContain(acct.foreign);
    const preview = await call('POST', `/payroll-import/sessions/${s!.id}/generate-je`, {});
    expect(preview.text).not.toContain(FOREIGN);
    expect(preview.text).not.toContain(acct.foreign);
    expect((await call('PUT', path, { providerKey: 'payroll_relief_gl', mappings: [{ sourceDescription: 'Zebra line', accountId: acct.a }] })).status).toBe(200);
  });
});

describe('trial balance account ids', () => {
  let groupingId = '';
  beforeAll(async () => {
    const g = await call('POST', '/tb/groupings', { name: 'Sheet' });
    expect(g.status).toBe(201);
    groupingId = ((g.json['grouping'] ?? g.json) as { id: string }).id;
  });

  it('leadsheet membership takes only this company\'s and shared accounts', async () => {
    for (const id of [acct.foreign, acct.b, crypto.randomUUID()]) {
      expect((await call('PUT', `/tb/groupings/membership/${id}`, { groupingId })).status).toBe(404);
    }
    expect(await db.select().from(tbGroupingAccounts).where(eq(tbGroupingAccounts.companyId, mine.companyA))).toHaveLength(0);
    for (const id of [acct.a, acct.shared]) {
      expect((await call('PUT', `/tb/groupings/membership/${id}`, { groupingId })).status).toBe(204);
    }
    expect((await call('PUT', `/tb/groupings/membership/${acct.a}`, { groupingId: null })).status).toBe(204);
  });

  it('notes, tickmarks and cash-flow choices do the same', async () => {
    expect((await call('POST', '/tb/tickmarks/seed-defaults')).status).toBe(200);
    const marks = (await call('GET', '/tb/tickmarks')).json['tickmarks'] as Array<{ id: string }>;
    const tick = (accountId: string) => call('POST', '/tb/tickmark-applications', { periodEnd: '2026-08-31', accountId, column: 'adjusted', tickmarkId: marks[0]!.id });
    const note = (accountId: string) => call('POST', '/tb/notes', { periodEnd: '2026-08-31', accountId, body: 'x' });
    const cash = (o: Row) => call('PUT', '/tb/fs/cash-flow-overrides', { overrides: [{ classification: 'operating', ...o }] });
    for (const id of [acct.foreign, acct.b]) {
      expect((await tick(id)).status).toBe(404);
      expect((await note(id)).status).toBe(404);
      expect((await cash({ accountId: id })).status).toBe(400);
    }
    expect((await cash({ groupingId: crypto.randomUUID() })).status).toBe(400);
    expect(await db.select().from(fsCashFlowOverrides).where(eq(fsCashFlowOverrides.tenantId, mine.tenantId))).toHaveLength(0);
    expect((await tick(acct.shared)).status).toBe(201);
    expect((await note(acct.a)).status).toBe(201);
    expect((await cash({ accountId: acct.a })).status).toBe(204);
    expect((await cash({ groupingId })).status).toBe(204);
    // Clearing a choice stored for an account that is out of scope still works.
    await db.insert(fsCashFlowOverrides).values({ tenantId: mine.tenantId, companyId: mine.companyA, accountId: acct.b, classification: 'investing' });
    expect((await cash({ accountId: acct.b, classification: null })).status).toBe(204);
  });
});

describe('accrual schedule account ids', () => {
  const schedule = (o: Row = {}) => ({
    companyId: mine.companyA, kind: 'prepaid', description: 'Policy', balanceAccountId: acct.a2, recognitionAccountId: acct.a,
    totalAmount: '120.00', startDate: '2026-07-01', months: 12, method: 'full_month', ...o,
  });

  it('create and edit refuse a sibling company\'s account', async () => {
    expect((await call('POST', '/practice/accruals/schedules', schedule({ recognitionAccountId: acct.b }))).status).toBe(400);
    expect((await call('POST', '/practice/accruals/schedules', schedule({ recognitionAccountId: acct.foreign }))).status).toBe(400);
    const ok = await call('POST', '/practice/accruals/schedules', schedule({ recognitionAccountId: acct.shared }));
    expect(ok.status).toBe(201);
    const id = (ok.json['schedule'] as { id: string }).id;
    // The schedule's own company decides, not the one in the body.
    expect((await call('PUT', `/practice/accruals/schedules/${id}`, schedule({ companyId: mine.companyB, recognitionAccountId: acct.b }))).status).toBe(400);
    expect((await call('PUT', `/practice/accruals/schedules/${id}`, schedule())).status).toBe(200);
  });

  it('the CSV import refuses a sibling company\'s account number', async () => {
    const line = (no: string, name: string) => `prepaid,${name},1400,${no},2026-07-01,120.00,12,full_month`;
    const r = await call('POST', '/practice/accruals/import', { companyId: mine.companyA, csv: [line('6000', 'Own'), line('6001', 'Sibling')].join('\n') });
    expect(r.json).toMatchObject({ created: 1, errors: [{ row: 2 }] });
    const rows = await db.select().from(accrualSchedules).where(and(eq(accrualSchedules.tenantId, mine.tenantId), eq(accrualSchedules.recognitionAccountId, acct.b)));
    expect(rows).toHaveLength(0);
  });
});

describe('conditional rule ids', () => {
  const rulesPath = '/practice/conditional-rules';
  const cond = { type: 'leaf', field: 'descriptor', operator: 'contains', value: 'zebra' };
  const rule = (actions: unknown, o: Row = {}) => ({ name: 'R', conditions: cond, actions, ...o });
  const split = (accountId: string, tagId?: string) => [{ type: 'split_by_percentage', splits: [{ accountId, percent: 50, ...(tagId ? { tagId } : {}) }, { accountId: acct.a, percent: 50 }] }];

  it('create, edit and import refuse another client\'s account, vendor and tag, wherever they are', async () => {
    const bad: Array<Row> = [
      rule([{ type: 'set_account', accountId: acct.foreign }]),
      rule([{ type: 'set_vendor', vendorId: foreignVendor }]),
      rule([{ type: 'set_tag', tagId: foreignTag }]),
      rule(split(acct.foreign)),
      rule(split(acct.a, foreignTag)),
      rule({ if: cond, then: [{ type: 'mark_for_review' }], elif: [{ if: cond, then: [{ type: 'set_account', accountId: acct.foreign }] }] }),
      rule({ if: cond, then: [{ type: 'mark_for_review' }], else: [{ type: 'set_vendor', vendorId: foreignVendor }] }),
      rule([{ type: 'mark_for_review' }], { conditions: { type: 'group', op: 'AND', children: [cond, { type: 'leaf', field: 'account_source_id', operator: 'equals', value: acct.foreign }] } }),
      rule([{ type: 'mark_for_review' }], { companyId: other.companyA }),
    ];
    const ok = await call('POST', rulesPath, rule([{ type: 'set_account', accountId: acct.a }, { type: 'set_vendor', vendorId: ownVendor }, { type: 'set_tag', tagId: ownTag }]));
    expect(ok.status).toBe(201);
    const id = String(ok.json['id']);
    for (const [i, b] of bad.entries()) {
      const c = await call('POST', rulesPath, b);
      expect([i, c.status]).toEqual([i, 400]);
      expect(c.text).not.toContain(FOREIGN);
      expect([i, (await call('PUT', `${rulesPath}/${id}`, b)).status]).toEqual([i, 400]);
      expect([i, (await call('POST', `${rulesPath}/import`, { version: 1, rules: [b] })).status]).toEqual([i, 400]);
    }
    expect((await call('PUT', `${rulesPath}/${id}`, { name: 'Renamed' })).status).toBe(200);
    expect(await db.select().from(conditionalRules).where(eq(conditionalRules.tenantId, mine.tenantId))).toHaveLength(1);
    await db.delete(conditionalRules).where(eq(conditionalRules.tenantId, mine.tenantId));
  });

  it('a global rule takes targets of the firm\'s own clients only', async () => {
    const g = (actions: unknown) => call('POST', rulesPath, rule(actions, { scope: 'global_firm' }));
    expect((await g([{ type: 'set_vendor', vendorId: foreignVendor }])).status).toBe(400);
    expect((await g([{ type: 'set_account', accountId: acct.foreign }])).status).toBe(400);
    const ok = await g([{ type: 'set_account', accountId: acct.a }, { type: 'set_vendor', vendorId: ownVendor }]);
    expect(ok.status).toBe(201);
    // Once the other client is managed by the firm, its ids are fine in a global rule.
    await db.insert(tenantFirmAssignments).values({ tenantId: other.tenantId, firmId });
    expect((await g([{ type: 'set_account', accountId: acct.foreign }])).status).toBe(201);
    await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, other.tenantId));
    await db.delete(conditionalRules).where(eq(conditionalRules.ownerFirmId, firmId));
  });

  for (const tiered of [false, true]) {
    for (const scope of ['tenant_user', 'global_firm'] as const) {
      if (!tiered && scope === 'global_firm') continue;
      it(`a stored foreign id stages nothing and shows no name (tiers ${tiered ? 'on' : 'off'}, ${scope})`, async () => {
        await db.update(tenantFeatureFlags).set({ enabled: tiered })
          .where(and(eq(tenantFeatureFlags.tenantId, mine.tenantId), eq(tenantFeatureFlags.flagKey, 'RULES_TIERED_V1')));
        await db.insert(conditionalRules).values({
          tenantId: scope === 'global_firm' ? null : mine.tenantId, name: 'Old', priority: 1, conditions: cond as never, scope,
          ownerUserId: scope === 'global_firm' ? null : mine.userId, ownerFirmId: scope === 'global_firm' ? firmId : null,
          actions: [
            { type: 'set_account', accountId: acct.foreign }, { type: 'set_vendor', vendorId: foreignVendor }, { type: 'set_tag', tagId: foreignTag },
          ] as never,
        });
        const [conn] = await db.insert(bankConnections).values({ tenantId: mine.tenantId, companyId: mine.companyA, accountId: acct.a2, provider: 'manual', institutionName: 'Bank' }).returning();
        const [item] = await db.insert(bankFeedItems).values({
          tenantId: mine.tenantId, companyId: mine.companyA, bankConnectionId: conn!.id, feedDate: '2026-06-01', amount: '12.0000', description: 'ZEBRA', status: 'pending',
        }).returning();
        await applyService.applyForFeedItem(mine.tenantId, {
          id: item!.id, description: 'ZEBRA', originalDescription: null, amount: '12.0000', feedDate: '2026-06-01', bankConnectionAccountId: acct.a2,
        });
        const [after] = await db.select().from(bankFeedItems).where(eq(bankFeedItems.id, item!.id));
        expect([after!.suggestedAccountId, after!.suggestedContactId, after!.suggestedTagId]).toEqual([null, null, null]);
        const copied = await db.select().from(contacts).where(and(eq(contacts.tenantId, mine.tenantId), sql`${contacts.displayName} LIKE ${`${FOREIGN}%`}`));
        expect(copied).toHaveLength(0);
        const ev = await call('POST', `${rulesPath}/evaluate`, { description: 'zebra', amount: '12.00', bankAccountId: acct.a2 });
        expect(ev.status).toBe(200);
        expect(ev.text).not.toContain(acct.foreign);
        expect(ev.text).not.toContain(foreignVendor);
        await db.delete(bankFeedItems).where(eq(bankFeedItems.id, item!.id));
        await db.execute(sql`DELETE FROM conditional_rule_audit WHERE tenant_id = ${mine.tenantId}`);
        await db.delete(conditionalRules).where(sql`${conditionalRules.tenantId} = ${mine.tenantId} OR ${conditionalRules.ownerFirmId} = ${firmId}`);
        await db.delete(bankConnections).where(eq(bankConnections.id, conn!.id));
      });
    }
  }

  it('a bank line that already carries foreign suggestions shows no names', async () => {
    const [conn] = await db.insert(bankConnections).values({ tenantId: mine.tenantId, companyId: mine.companyA, accountId: acct.a2, provider: 'manual', institutionName: 'Bank' }).returning();
    const [item] = await db.insert(bankFeedItems).values({
      tenantId: mine.tenantId, companyId: mine.companyA, bankConnectionId: conn!.id, feedDate: '2026-06-01', amount: '12.0000', description: 'OLD', status: 'pending',
      suggestedAccountId: acct.foreign, suggestedContactId: foreignVendor, suggestedTagId: foreignTag,
    }).returning();
    const list = await bankFeedService.list(mine.tenantId, { limit: 50, offset: 0 });
    expect(JSON.stringify(list)).toContain(item!.id);
    expect(JSON.stringify(list)).not.toContain(FOREIGN);
    // Accepting it as it is posts nothing under the other client's contact or tag.
    await bankFeedService.categorize(mine.tenantId, item!.id, { accountId: acct.a }, mine.userId, mine.companyA).catch(() => undefined);
    const lines = await db.select({ contactId: transactions.contactId, tagId: journalLines.tagId }).from(transactions)
      .innerJoin(journalLines, eq(journalLines.transactionId, transactions.id)).where(eq(transactions.tenantId, mine.tenantId));
    expect(lines.some((l) => l.contactId === foreignVendor || l.tagId === foreignTag)).toBe(false);
  });
});

describe('portal question transaction ids', () => {
  const path = '/practice/portal/questions';
  const count = async () => (await db.select().from(portalQuestions).where(eq(portalQuestions.tenantId, mine.tenantId))).length;

  it('one question and the bulk ask refuse a transaction of another client or company', async () => {
    const own = await mkTxn(mine, mine.companyA);
    const noCompany = await mkTxn(mine, null);
    const sibling = await mkTxn(mine, mine.companyB);
    const foreign = await mkTxn(other, other.companyA);
    const ask = (o: Row) => call('POST', path, { companyId: mine.companyA, body: 'What is this?', ...o });
    const bulk = (transactionIds: string[]) => call('POST', `${path}/bulk`, { companyId: mine.companyA, body: 'What is this?', transactionIds });
    for (const id of [foreign, sibling, crypto.randomUUID()]) {
      expect((await ask({ transactionId: id })).status).toBe(404);
      expect((await bulk([own, id])).status).toBe(404);
    }
    const [line] = await db.insert(journalLines).values({ tenantId: other.tenantId, transactionId: foreign, accountId: acct.foreign, debit: '10', credit: '0' }).returning();
    expect((await ask({ transactionId: own, splitLineId: line!.id })).status).toBe(404);
    expect(await count()).toBe(0);
    expect((await ask({ transactionId: own })).status).toBe(201);
    expect((await ask({})).status).toBe(201);
    expect((await bulk([own, noCompany])).status).toBe(201);
    expect(await count()).toBe(4);
  });
});
