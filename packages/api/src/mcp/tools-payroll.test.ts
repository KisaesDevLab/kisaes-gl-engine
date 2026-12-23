// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The payroll import tools, through the real dispatcher.

import crypto from 'crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { PayrollLineType, type ColumnMapConfig } from '@kis-books/shared';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
import { db, pool } from '../db/index.js';
import {
  accounts, auditLog, companies, payrollAccountMapping, payrollCheckRegisterRows, payrollDescriptionAccountMap, payrollImportRows, payrollImportSessions, transactions,
} from '../db/schema/index.js';
import { setUserPermissions } from '../services/permission.service.js';
import * as importService from '../services/payroll-import.service.js';
import { dispatchValidation } from '../services/payroll-validation.service.js';
import { scrub } from './tax-id-scrub.js';
import {
  addCompany, callTool as callRaw, cleanMcpDb, data, failure, grant, makeClient, makeKey, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';

const ID = '00000000-0000-4000-8000-000000000001';
type Row = Record<string, unknown>;
interface Payroll { client: TestClient; companyId: string; wages: string; fit: string; clearing: string }

let alpha: Payroll;
let stranger: Payroll;
let file: Payroll;
let sibling: Payroll;
let staffId = '';
let key = '';

async function setUp(client: TestClient, companyId = client.companyId): Promise<Payroll> {
  const make = async (name: string, accountType: string, accountNumber: string) => (await db.insert(accounts)
    .values({ tenantId: client.tenantId, companyId, name, accountType, accountNumber: companyId === client.companyId ? accountNumber : `${accountNumber}-2` }).returning())[0]!.id;
  const p = { client, companyId, wages: await make('T Wages', 'expense', '69000'), fit: await make('T FIT Payable', 'liability', '29100'), clearing: await make('T Checking', 'asset', '19100') };
  await importService.saveAccountMappings(client.tenantId, companyId, {
    [PayrollLineType.GROSS_WAGES_EXPENSE]: p.wages, [PayrollLineType.FIT_PAYABLE]: p.fit, [PayrollLineType.PAYROLL_CLEARING]: p.clearing,
  });
  return p;
}

const MAPPING: ColumnMapConfig = {
  header_row: 0, data_start_row: 1,
  mappings: {
    employee_name: { source: 'Employee' }, check_date: { source: 'Check Date' },
    gross_pay: { source: 'Gross' }, federal_income_tax: { source: 'FIT' }, net_pay: { source: 'Net' },
  },
};

async function insertSession(p: Payroll, over: Partial<typeof payrollImportSessions.$inferInsert> = {}): Promise<string> {
  const [s] = await db.insert(payrollImportSessions).values({
    tenantId: p.client.tenantId, companyId: p.companyId, importMode: 'employee_level', originalFilename: 'payroll 123-45-6789.csv',
    filePath: '/secret/payroll.csv', fileHash: 'hash-' + crypto.randomUUID(), status: 'uploaded', rowCount: 1,
    metadata: { headers: ['Employee', 'Check Date', 'Gross', 'FIT', 'Net'] }, ...over,
  }).returning();
  return s!.id;
}

/** A mapped employee-level session of one check. */
async function mapped(p: Payroll, date: string, over: Partial<typeof payrollImportSessions.$inferInsert> = {}): Promise<string> {
  const id = await insertSession(p, over);
  await db.insert(payrollImportRows).values({ sessionId: id, rowNumber: 1, rawData: { Employee: 'Ada Lovelace', 'Check Date': date, Gross: '1000.00', FIT: '100.00', Net: '900.00' } });
  await importService.applyMapping(p.client.tenantId, id, MAPPING);
  return id;
}
async function ready(p: Payroll, date: string, over: Partial<typeof payrollImportSessions.$inferInsert> = {}): Promise<string> {
  const id = await mapped(p, date, over);
  expect((await dispatchValidation(p.client.tenantId, id)).errorRows).toBe(0);
  return id;
}
const session = async (id: string) => (await db.select().from(payrollImportSessions).where(eq(payrollImportSessions.id, id)))[0]!;
const entries = async (p: Payroll) => db.select().from(transactions).where(and(eq(transactions.tenantId, p.client.tenantId), eq(transactions.source, 'payroll_import')));
const lock = (p: Payroll, lockDate: string | null) => db.update(companies).set({ lockDate }).where(eq(companies.id, p.companyId));

/** A call for Alpha unless it names another company; the staff member works in two client files. */
const callTool = (token: string, name: string, args: Row = {}) => callRaw(token, name, { company_id: alpha.companyId, ...args });

async function confirmed(token: string, name: string, args: Row) {
  const preview = data(await callTool(token, name, args));
  return callTool(token, name, { ...args, confirm_token: preview['confirm_token'] });
}

const wipe = () => db.execute(sql`TRUNCATE payroll_import_rows, payroll_import_errors, payroll_import_column_mappings, payroll_check_register_rows,
  payroll_import_sessions, payroll_description_account_map, transaction_tags, journal_lines, transactions CASCADE`);

async function clean() {
  await wipe();
  await db.execute(sql`TRUNCATE payroll_account_mapping, gl_version_stamps CASCADE`);
  await cleanMcpDb();
}

beforeAll(async () => {
  await clean();
  await setUpSystem();
  alpha = await setUp(await makeClient('Alpha', []));
  stranger = await setUp(await makeClient('Stranger', []));
  file = await setUp(await makeClient('File', []));
  sibling = await setUp(file.client, await addCompany(file.client, 'Sibling Co'));
  staffId = await makeStaff(alpha.client);
  await grant(staffId, file.client, 'accountant');
  key = await makeKey(staffId, alpha.client.tenantId, 'practice');
}, 60_000);

beforeEach(async () => { await wipe(); });

afterAll(async () => {
  await clean();
  await pool.end();
});

const READS: Record<string, Row> = { list_payroll_imports: {}, get_payroll_import: { payroll_import_id: ID }, list_payroll_account_mappings: {} };
const WRITES: Record<string, Row> = {
  validate_payroll_import: { payroll_import_id: ID },
  set_payroll_account_mapping: { line_type: 'fit_payable', account_id: ID },
  post_payroll_import: { payroll_import_id: ID },
  reverse_payroll_import: { payroll_import_id: ID, reason: 'x' },
};

describe('who may use the payroll import tools', () => {
  const all = { ...READS, ...WRITES };
  const codes = async (token: string, set: Record<string, Row>, extra: Row = {}) => {
    const out = new Set<string | undefined>();
    for (const [name, args] of Object.entries(set)) out.add(failure(await callTool(token, name, { ...args, ...extra }))?.split(':')[0]);
    return [...out].sort();
  };

  it('needs the Practice scopes, the permission, a staff role and AI consent', async () => {
    const { tenantId } = alpha.client;
    expect(await codes(await makeKey(staffId, tenantId, 'read,write,reports,banking,invoicing'), all)).toEqual(['SCOPE_DENIED']);
    const view = await makeKey(staffId, tenantId, 'practice_read');
    expect(await codes(view, WRITES)).toEqual(['SCOPE_DENIED']);
    expect(await codes(view, { list_payroll_imports: {}, list_payroll_account_mappings: {} })).toEqual([undefined]);

    const clerk = await makeStaff(alpha.client, 'bookkeeper');
    const k = await makeKey(clerk, tenantId, 'all');
    await setUserPermissions(tenantId, clerk, { overrides: { payroll_import: 'view' } });
    expect(await codes(k, WRITES)).toEqual(['PERMISSION_DENIED']);
    expect(failure(await callTool(k, 'list_payroll_imports'))).toBeUndefined();
    await setUserPermissions(tenantId, clerk, { overrides: { payroll_import: 'none' } });
    expect(await codes(k, all)).toEqual(['PERMISSION_DENIED']);

    expect(await codes(await makeKey(await makeStaff(alpha.client, 'readonly'), tenantId, 'all'), READS)).toEqual(['PRACTICE_STAFF_ONLY']);
    expect(await codes(await makeKey(await makeStaff(alpha.client, 'owner', 'client'), tenantId, 'all'), READS)).toEqual(['FEATURE_NOT_AVAILABLE']);
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, alpha.companyId));
    expect(await codes(key, all)).toEqual(['AI_NOT_OPTED_IN']);
    await db.update(companies).set({ aiEnabled: true }).where(eq(companies.id, alpha.companyId));
  });

  it('checks the company of the payroll import itself, not only the one of the call', async () => {
    const theirs = await ready(stranger, '2026-06-15');
    const of = await ready(sibling, '2026-06-15');
    const none = await ready(file, '2026-08-15', { companyId: null });
    const tools: Array<[string, Row]> = [['get_payroll_import', {}], ['validate_payroll_import', {}], ['post_payroll_import', {}], ['reverse_payroll_import', { reason: 'x' }]];
    const tryAll = async (payroll_import_id: string, company_id: string, token = key) => {
      const out = new Set<string | undefined>();
      for (const [name, args] of tools) out.add(failure(await callTool(token, name, { ...args, payroll_import_id, company_id })));
      return [...out].map((m) => m?.split('.')[0]);
    };
    expect(await tryAll(theirs, alpha.companyId)).toEqual(['NOT_FOUND: Import session not found']);
    expect((await tryAll(of, file.companyId))[0]).toMatch(/^WRONG_COMPANY/);
    expect((await tryAll(none, file.companyId))[0]).toMatch(/^NO_COMPANY/);
    // A key limited to the other company does not learn that the import exists.
    const limited = await makeKey(staffId, file.client.tenantId, 'practice', file.companyId);
    expect(await tryAll(of, file.companyId, limited)).toEqual(['NOT_FOUND: Import session not found']);

    await db.execute(sql`INSERT INTO accountant_company_exclusions (user_id, company_id) VALUES (${staffId}, ${sibling.companyId})`);
    try {
      expect(await tryAll(of, file.companyId)).toEqual(['NOT_FOUND: Import session not found']);
      expect((await tryAll(of, sibling.companyId))[0]).toMatch(/^ACCESS_DENIED/);
      const listed = data<{ total: number }>(await callTool(key, 'list_payroll_imports', { company_id: file.companyId }));
      expect(listed.total).toBe(0);
    } finally { await db.execute(sql`DELETE FROM accountant_company_exclusions WHERE user_id = ${staffId}`); }
    expect(await entries(file)).toHaveLength(0);
  });

  it('lists only the company of the call, and opens an untied import where there is one company', async () => {
    await ready(file, '2026-06-15');
    const of = await ready(sibling, '2026-06-15');
    expect(data(await callTool(key, 'list_payroll_imports', { company_id: sibling.companyId }))).toMatchObject({ total: 1, payroll_imports: [{ id: of }] });
    const untied = await ready(alpha, '2026-06-15', { companyId: null });
    expect(failure(await callTool(key, 'get_payroll_import', { payroll_import_id: untied }))).toBeUndefined();
  });
});

describe('what a payroll answer holds', () => {
  it('scrubs tax ids and long numbers, and leaves dates and amounts', () => {
    expect(scrub('SSN 123-45-6789, 123 45 6789, 123456789 EIN 12-3456789 acct 000123456789')).not.toMatch(/\d{4}/);
    for (const id of ['123-456789', '12 3456789', '12345-6789', '123.45.6789', '123\u201345\u20136789', '123 - 45 - 6789', '123/45/6789', '12_3456789']) {
      expect(scrub(`x ${id} y`), id).toBe('x [number removed] y');
    }
    for (const text of ['Wages 2026-06-15 1000.00 check 10452', '06/15/2026 1,234.56', '2026-06-15 to 2026-06-30', '1000.00 2000.00', '$123,456,789.00', '555-0100', 'check 10452 2026-06-15', 'Net 900.00 2026-06-15']) {
      expect(scrub(text)).toBe(text);
    }
  });

  it('shows no employee, payee, path, hash or tax id', async () => {
    const id = await ready(alpha, '2026-06-15');
    await db.insert(payrollCheckRegisterRows).values({ sessionId: id, rowNumber: 1, checkDate: '2026-06-15', payeeName: 'Ada Lovelace', amount: '900.00', memo: 'acct 000123456789' });
    await db.insert(payrollImportRows).values((await db.select().from(payrollImportRows).where(eq(payrollImportRows.sessionId, id)))
      .map((r) => ({ sessionId: id, rowNumber: 2, rawData: r.rawData, mappedData: r.mappedData })));
    const all = JSON.stringify([
      data(await callTool(key, 'list_payroll_imports')), data(await callTool(key, 'get_payroll_import', { payroll_import_id: id })),
      data(await callTool(key, 'validate_payroll_import', { payroll_import_id: id })), data(await callTool(key, 'post_payroll_import', { payroll_import_id: id })),
    ]);
    expect(all).toContain('DUPLICATE_EMPLOYEE');
    expect(all).not.toMatch(/Lovelace|secret|hash-|123-45-6789|000123456789/);
    expect(data(await callTool(key, 'get_payroll_import', { payroll_import_id: id }))).toMatchObject({ checks: { count: 1, posted: 0, total: '900.00' } });
  });
});

describe('checking and mapping', () => {
  it('validates, and leaves a posted or reversed import alone', async () => {
    const id = await mapped(alpha, '2026-06-15');
    expect(data(await callTool(key, 'validate_payroll_import', { payroll_import_id: id }))).toMatchObject({ status: 'validated', with_errors: 0 });
    expect(await db.select().from(auditLog).where(and(eq(auditLog.entityId, id), eq(auditLog.userId, staffId)))).toHaveLength(1);
    for (const status of ['posted', 'cancelled']) {
      await db.update(payrollImportSessions).set({ status }).where(eq(payrollImportSessions.id, id));
      expect(failure(await callTool(key, 'validate_payroll_import', { payroll_import_id: id }))).toMatch(/^PAYROLL_NOT_OPEN/);
      expect((await session(id)).status).toBe(status);
    }
  });

  it('maps only to active accounts of the company, and says what was there', async () => {
    const set = (account_id: string) => callTool(key, 'set_payroll_account_mapping', { line_type: 'futa_payable', account_id });
    expect(data(await set(alpha.fit))).toMatchObject({ account_name: 'T FIT Payable', previous_account: null });
    expect(data(await set(alpha.clearing))).toMatchObject({ previous_account: { account_id: alpha.fit } });
    expect(failure(await set(stranger.fit))).toMatch(/^ACCOUNT_NOT_FOUND/);
    await db.update(accounts).set({ isActive: false }).where(eq(accounts.id, alpha.fit));
    expect(failure(await set(alpha.fit))).toMatch(/^ACCOUNT_INACTIVE/);
    await db.update(accounts).set({ isActive: true }).where(eq(accounts.id, alpha.fit));
    const list = data<{ mappings: Row[] }>(await callTool(key, 'list_payroll_account_mappings'));
    expect(list.mappings.find((m) => m['line_type'] === 'futa_payable')).toMatchObject({ account: { account_id: alpha.clearing } });
    expect(list.mappings.find((m) => m['line_type'] === 'contractor_payable')).toMatchObject({ account: null });
    await db.delete(payrollAccountMapping).where(and(eq(payrollAccountMapping.companyId, alpha.companyId), eq(payrollAccountMapping.lineType, 'futa_payable')));
  });
});

describe('posting and reversing', () => {
  it('previews without posting, posts once, then reverses once', async () => {
    const id = await ready(alpha, '2026-06-15');
    const preview = data(await callTool(key, 'post_payroll_import', { payroll_import_id: id }));
    expect(preview).toMatchObject({ done: false, preview: { entry_count: 1, entries: [{ date: '2026-06-15', total_debits: '1000.00' }] } });
    expect(JSON.stringify(preview)).toContain('T Wages');
    expect(await entries(alpha)).toHaveLength(0);
    const args = { payroll_import_id: id, confirm_token: preview['confirm_token'] };
    expect(data(await callTool(key, 'post_payroll_import', args))).toMatchObject({ posted: true, entry_count: 1 });
    expect(failure(await callTool(key, 'post_payroll_import', args))).toBeDefined();
    const [entry] = await entries(alpha);
    expect(entry).toMatchObject({ companyId: alpha.companyId, status: 'posted' });
    expect((await session(id)).status).toBe('posted');
    expect(failure(await callTool(key, 'post_payroll_import', { payroll_import_id: id }))).toMatch(/^PAYROLL_ALREADY_POSTED/);

    const undo = { payroll_import_id: id, reason: 'Wrong file' };
    expect(data(await callTool(key, 'reverse_payroll_import', undo))).toMatchObject({ preview: { entries_to_void: 1, entries: [{ transaction_id: entry!.id }] } });
    expect((await entries(alpha))[0]!.status).toBe('posted');
    expect(data(await confirmed(key, 'reverse_payroll_import', undo))).toMatchObject({ reversed: true, entries_voided: 1 });
    expect((await entries(alpha)).find((e) => e.id === entry!.id)!.status).toBe('void');
    expect((await session(id)).status).toBe('cancelled');
    expect(failure(await callTool(key, 'reverse_payroll_import', undo))).toMatch(/^PAYROLL_NOT_POSTED/);
  });

  it('refuses the code when a mapping changed after the preview', async () => {
    const id = await ready(alpha, '2026-06-15');
    const preview = data(await callTool(key, 'post_payroll_import', { payroll_import_id: id }));
    await importService.saveAccountMappings(alpha.client.tenantId, alpha.companyId, { [PayrollLineType.FIT_PAYABLE]: alpha.clearing });
    expect(failure(await callTool(key, 'post_payroll_import', { payroll_import_id: id, confirm_token: preview['confirm_token'] }))).toBeDefined();
    await importService.saveAccountMappings(alpha.client.tenantId, alpha.companyId, { [PayrollLineType.FIT_PAYABLE]: alpha.fit });
    expect(await entries(alpha)).toHaveLength(0);
  });

  it('refuses an import that is not validated, a check register, the same file twice and the same dates twice', async () => {
    const code = async (id: string) => failure(await callTool(key, 'post_payroll_import', { payroll_import_id: id }))?.split(':')[0];
    expect(await code(await mapped(alpha, '2026-06-15'))).toBe('PAYROLL_NOT_READY');
    expect(await code(await insertSession(alpha, { importMode: 'check_register', status: 'validated' }))).toBe('USE_THE_APP');
    const first = await ready(alpha, '2026-06-15', { fileHash: 'same' });
    data(await confirmed(key, 'post_payroll_import', { payroll_import_id: first }));
    expect(await code(await ready(alpha, '2026-09-15', { fileHash: 'same' }))).toBe('PAYROLL_DUPLICATE_FILE');
    expect(await code(await ready(alpha, '2026-06-15'))).toBe('PAYROLL_OVERLAP');
    expect(await entries(alpha)).toHaveLength(1);
  });

  it('refuses a mapping that points at an account of another client', async () => {
    const id = await ready(alpha, '2026-06-15');
    // Saving one is refused now; an older version could have stored it.
    await expect(importService.saveAccountMappings(alpha.client.tenantId, alpha.companyId, { [PayrollLineType.FIT_PAYABLE]: stranger.fit })).rejects.toThrow(/not found/);
    await db.execute(sql`UPDATE payroll_account_mapping SET account_id = ${stranger.fit}
      WHERE tenant_id = ${alpha.client.tenantId} AND company_id = ${alpha.companyId} AND line_type = ${PayrollLineType.FIT_PAYABLE}`);
    const why = failure(await callTool(key, 'post_payroll_import', { payroll_import_id: id }));
    const list = JSON.stringify(data(await callTool(key, 'list_payroll_account_mappings')));
    await importService.saveAccountMappings(alpha.client.tenantId, alpha.companyId, { [PayrollLineType.FIT_PAYABLE]: alpha.fit });
    expect(why).toMatch(/^[A-Z_]+: /);
    expect(list).not.toContain(stranger.fit);
    expect(await entries(alpha)).toHaveLength(0);
  });

  it('posts a ready-made journal entry file once its descriptions have accounts, with file text scrubbed and marked', async () => {
    const id = await insertSession(alpha, { importMode: 'prebuilt_je', status: 'mapped', rowCount: 2 });
    await db.insert(payrollImportRows).values([['Wages 123-45-6789', '500.00', ''], ['Checks', '', '500.00']].map(([Description, Debit, Credit], i) => ({
      sessionId: id, rowNumber: i + 1, rawData: { Date: '06/15/2026', Description, Debit, Credit, Memo: '', Reference: '' },
    })));
    const post = () => callTool(key, 'post_payroll_import', { payroll_import_id: id });
    await dispatchValidation(alpha.client.tenantId, id);
    await db.update(payrollImportSessions).set({ status: 'validated' }).where(eq(payrollImportSessions.id, id));
    expect(failure(await post())).toMatch(/^[A-Z_]+: .*description/i);
    const detail = data<{ descriptions: Row[] }>(await callTool(key, 'get_payroll_import', { payroll_import_id: id }));
    expect(detail.descriptions).toHaveLength(2);
    expect(JSON.stringify(detail)).toContain('payroll file');
    for (const [sourceDescription, accountId] of [['Wages 123-45-6789', alpha.wages], ['Checks', alpha.clearing]] as const) {
      await db.insert(payrollDescriptionAccountMap).values({ tenantId: alpha.client.tenantId, companyId: alpha.companyId, providerKey: 'payroll_relief_gl', sourceDescription, accountId });
    }
    const shown = JSON.stringify([detail, data(await post())]);
    expect(shown).not.toContain('123-45-6789');
    expect(data(await confirmed(key, 'post_payroll_import', { payroll_import_id: id }))).toMatchObject({ posted: true, entry_count: 1 });
    expect(await entries(alpha)).toHaveLength(1);
  });

  it('refuses a closed month, posting and reversing, also after the preview', async () => {
    const id = await ready(alpha, '2026-06-15');
    const post = { payroll_import_id: id };
    const undo = { ...post, reason: 'x' };
    const preview = data(await callTool(key, 'post_payroll_import', post));
    await lock(alpha, '2026-06-30');
    try {
      expect(failure(await callTool(key, 'post_payroll_import', post))).toMatch(/^TB_PERIOD_LOCKED/);
      expect(failure(await callTool(key, 'post_payroll_import', { ...post, confirm_token: preview['confirm_token'] }))).toMatch(/^TB_PERIOD_LOCKED/);
      expect(await entries(alpha)).toHaveLength(0);
      await lock(alpha, null);
      data(await confirmed(key, 'post_payroll_import', post));
      await lock(alpha, '2026-06-30');
      expect(failure(await callTool(key, 'reverse_payroll_import', undo))).toMatch(/^TB_PERIOD_LOCKED/);
      expect((await session(id)).status).toBe('posted');
    } finally { await lock(alpha, null); }
  });

  it('refuses a month whose close is signed off and a completed trial balance, posting and reversing, also after the preview', async () => {
    const id = await ready(alpha, '2026-06-15');
    const post = { payroll_import_id: id };
    const undo = { ...post, reason: 'x' };
    const sign = () => db.execute(sql`INSERT INTO closes (tenant_id, company_id, period_start, period_end, status)
      VALUES (${alpha.client.tenantId}, ${alpha.companyId}, '2026-06-01', '2026-07-01', 'closed')`);
    const complete = () => db.execute(sql`INSERT INTO tb_status (tenant_id, company_id, tax_year, workflow_state) VALUES (${alpha.client.tenantId}, ${alpha.companyId}, 2026, 'complete')`);
    const reopen = async () => { await db.execute(sql`DELETE FROM closes`); await db.execute(sql`DELETE FROM tb_status`); };
    const refused = async (name: string, args: Row) => {
      for (const [close, code] of [[sign, /^CLOSE_SIGNED_OFF/], [complete, /^TB_COMPLETE/]] as const) {
        const token = data(await callTool(key, name, args))['confirm_token'];
        await close();
        expect(failure(await callTool(key, name, args))).toMatch(code);
        expect(failure(await callTool(key, name, { ...args, confirm_token: token }))).toMatch(code);
        await reopen();
      }
    };
    try {
      await refused('post_payroll_import', post);
      expect(await entries(alpha)).toHaveLength(0);
      data(await confirmed(key, 'post_payroll_import', post));
      await refused('reverse_payroll_import', undo);
      expect((await session(id)).status).toBe('posted');
    } finally { await reopen(); }
  });

  it('posts under the company of the import, and does not reverse entries the app put in another company', async () => {
    const id = await ready(sibling, '2026-06-15');
    const args = { payroll_import_id: id, company_id: sibling.companyId };
    data(await confirmed(key, 'post_payroll_import', args));
    const [entry] = await entries(file);
    expect(entry!.companyId).toBe(sibling.companyId);
    await db.update(transactions).set({ companyId: file.companyId }).where(eq(transactions.id, entry!.id));
    expect(failure(await callTool(key, 'reverse_payroll_import', { ...args, reason: 'x' }))).toMatch(/^WRONG_COMPANY/);
    expect((await entries(file))[0]!.status).toBe('posted');
  });
});
