// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The Trial Balance and adjusting entry tools, through the real dispatcher.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createAjeSchema } from '@kis-books/shared';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
import { db, pool } from '../db/index.js';
import {
  accounts, aiConfig, auditLog, companies, contacts, fsReportVersions, journalLines, tags, tbGroupingAccounts, tbNotes, tbTickmarkApplications, transactions,
} from '../db/schema/index.js';
import { setFlag } from '../services/feature-flags.service.js';
import { setUserPermissions } from '../services/permission.service.js';
import { createAje, voidAje } from '../services/tb/aje.service.js';
import { computeDraft, createReport } from '../services/tb/fs/fs-reports.service.js';
import { createGrouping, listTickmarks, saveTickmark } from '../services/tb/groupings.service.js';
import { setWorkflowState } from '../services/tb/signoffs.service.js';
import { createTaxEntry } from '../services/tb/tax-entries.service.js';
import { getTool } from './registry.js';
import {
  addCompany, callTool as callRaw, cleanMcpDb, data, failure, grant, makeClient, makeKey, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';

const FLAGS = ['TRIAL_BALANCE_V1', 'FINANCIAL_STATEMENTS_V1'] as const;
const READS: Record<string, Record<string, unknown>> = {
  get_workpaper_trial_balance: { period_end: '2026-06-30' },
  get_trial_balance_diagnostics: { period_end: '2026-06-30' },
  get_trial_balance_status: { period_end: '2026-06-30' },
  list_trial_balance_groupings: {},
  list_tax_code_mappings: {},
  list_adjusting_entries: {},
  list_workpaper_notes: { period_end: '2026-06-30' },
  get_schedule_m1_m2: { tax_year: 2026 },
  list_tax_entries: { tax_year: 2026 },
  get_financial_statements: {},
};
const ID = '00000000-0000-4000-8000-000000000001';
const WRITES: Record<string, Record<string, unknown>> = {
  set_account_grouping: { account_id: ID },
  create_adjusting_entry: { date: '2026-06-30', lines: [{ account_id: ID, debit: '1' }, { account_id: ID, credit: '1' }] },
  change_adjusting_entry: { adjusting_entry_id: ID, memo: 'x' },
  reverse_adjusting_entry: { adjusting_entry_id: ID },
  add_workpaper_note: { period_end: '2026-06-30', text: 'x' },
  add_workpaper_tickmark: { period_end: '2026-06-30', account_id: ID, tickmark_id: ID, column: 'adjusted' },
};

type Row = Record<string, unknown>;
interface Books { client: TestClient; companyId: string; cash: string; expense: string; equity: string }

let alpha: Books;
let stranger: Books;
let sibling: Books;
let staffId = '';
let key = '';

async function books(client: TestClient, companyId = client.companyId): Promise<Books> {
  const make = async (name: string, accountType: string, accountNumber: string) => (await db.insert(accounts)
    .values({ tenantId: client.tenantId, companyId, name, accountType, accountNumber: companyId === client.companyId ? accountNumber : `${accountNumber}-2` }).returning())[0]!.id;
  return {
    client, companyId, cash: await make('T Cash', 'asset', '19101'), expense: await make('T Supplies', 'expense', '69101'), equity: await make('T Equity', 'equity', '39101'),
  };
}

const lines = (b: Books, amount = '100.00') => [{ account_id: b.expense, debit: amount, description: 'June supplies' }, { account_id: b.cash, credit: amount }];
const post = (b: Books, txnDate: string, amount = '100.00', memo = 'Adjust') => createAje(b.client.tenantId, b.companyId, createAjeSchema.parse({
  txnDate, memo, basis: 'both',
  lines: [{ accountId: b.expense, debit: amount, credit: '0' }, { accountId: b.cash, debit: '0', credit: amount }],
}), b.client.ownerId);
const ajeCount = async (b: Books) => (await db.select({ id: transactions.id }).from(transactions)
  .where(and(eq(transactions.companyId, b.companyId), eq(transactions.txnType, 'aje')))).length;
const closeBooks = (b: Books, lockDate: string | null) => db.update(companies).set({ lockDate, lockDateSetAt: lockDate ? new Date() : null }).where(eq(companies.id, b.companyId));

/** A call for Alpha unless it names another company; the staff member works in two client files. */
const callTool = (token: string, name: string, args: Row = {}) => callRaw(token, name, { company_id: alpha.companyId, ...args });

async function confirmed(token: string, name: string, args: Row) {
  const preview = data(await callTool(token, name, args));
  return callTool(token, name, { ...args, confirm_token: preview['confirm_token'] });
}

async function clean() {
  await db.execute(sql`TRUNCATE fs_report_versions, fs_reports, fs_company_layouts, tb_grouping_accounts, tb_groupings, tb_tickmark_applications, tb_tickmarks,
    tb_notes, tb_leadsheet_signoffs, tb_tax_entry_lines, tb_tax_entries, tb_status, tb_aje_sequences, tag_activity_map, account_tax_assignments,
    activity_units, company_tax_profiles, gl_version_stamps, transaction_tags, tags CASCADE`);
  await cleanMcpDb();
}

beforeAll(async () => {
  await clean();
  await setUpSystem();
  alpha = await books(await makeClient('Alpha', FLAGS));
  stranger = await books(await makeClient('Stranger', FLAGS));
  const file = await makeClient('File', FLAGS);
  await books(file);
  sibling = await books(file, await addCompany(file, 'Sibling Co'));
  staffId = await makeStaff(alpha.client);
  await grant(staffId, file, 'accountant');
  key = await makeKey(staffId, alpha.client.tenantId, 'practice');
}, 60_000);

afterAll(async () => {
  await clean();
  await pool.end();
});

describe('who may use the Trial Balance tools', () => {
  const all = { ...READS, ...WRITES };
  const codes = async (token: string, set: Record<string, Row>, extra: Row = {}) => {
    const out = new Set<string | undefined>();
    for (const [name, args] of Object.entries(set)) out.add(failure(await callTool(token, name, { ...args, ...extra }))?.split(':')[0]);
    return [...out];
  };

  it('every read works for staff', async () => {
    for (const [name, args] of Object.entries(READS)) expect(failure(await callTool(key, name, args)), name).toBeUndefined();
  });

  it('needs the Practice scopes; changes need the one for changes', async () => {
    expect(await codes(await makeKey(staffId, alpha.client.tenantId, 'read,write,reports,banking,invoicing'), all)).toEqual(['SCOPE_DENIED']);
    const view = await makeKey(staffId, alpha.client.tenantId, 'practice_read');
    expect(await codes(view, WRITES)).toEqual(['SCOPE_DENIED']);
    expect(await codes(view, READS)).toEqual([undefined]);
  });

  it('needs trial_balance: view to read, full to change', async () => {
    const clerk = await makeStaff(alpha.client, 'bookkeeper');
    const k = await makeKey(clerk, alpha.client.tenantId, 'all');
    await setUserPermissions(alpha.client.tenantId, clerk, { overrides: { trial_balance: 'view' } });
    expect(await codes(k, READS)).toEqual([undefined]);
    expect(await codes(k, WRITES)).toEqual(['PERMISSION_DENIED']);
    await setUserPermissions(alpha.client.tenantId, clerk, { overrides: { trial_balance: 'none' } });
    expect(await codes(k, all)).toEqual(['PERMISSION_DENIED']);
  });

  it('is closed to the read-only role, portal users, other clients and clients with the feature off', async () => {
    expect(await codes(await makeKey(await makeStaff(alpha.client, 'readonly'), alpha.client.tenantId, 'all'), READS)).toEqual(['PRACTICE_STAFF_ONLY']);
    expect(await codes(await makeKey(await makeStaff(alpha.client, 'owner', 'client'), alpha.client.tenantId, 'all'), READS)).toEqual(['FEATURE_NOT_AVAILABLE']);
    expect(await codes(key, all, { company_id: stranger.companyId })).toEqual(['ACCESS_DENIED']);
    await setFlag(alpha.client.tenantId, 'FINANCIAL_STATEMENTS_V1', { enabled: false });
    expect(failure(await callTool(key, 'get_financial_statements'))).toMatch(/^FEATURE_OFF/);
    expect(failure(await callTool(key, 'list_adjusting_entries'))).toBeUndefined();
    await setFlag(alpha.client.tenantId, 'FINANCIAL_STATEMENTS_V1', { enabled: true });
    await setFlag(alpha.client.tenantId, 'TRIAL_BALANCE_V1', { enabled: false });
    expect(await codes(key, all)).toEqual(['FEATURE_OFF']);
    await setFlag(alpha.client.tenantId, 'TRIAL_BALANCE_V1', { enabled: true });
  });

  it('needs the AI consent', async () => {
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, alpha.companyId));
    expect(await codes(key, all)).toEqual(['AI_NOT_OPTED_IN']);
    await db.update(companies).set({ aiEnabled: true }).where(eq(companies.id, alpha.companyId));
    await db.update(aiConfig).set({ isEnabled: false });
    expect(await codes(key, all)).toEqual(['AI_SYSTEM_OFF']);
    await db.update(aiConfig).set({ isEnabled: true });
  });

  it('is closed for an excluded company', async () => {
    const [row] = (await db.execute(sql`INSERT INTO accountant_company_exclusions (user_id, company_id) VALUES (${staffId}, ${sibling.companyId}) RETURNING company_id`)).rows;
    expect(row).toBeDefined();
    expect(await codes(key, all, { company_id: sibling.companyId })).toEqual(['ACCESS_DENIED']);
    await db.execute(sql`DELETE FROM accountant_company_exclusions WHERE user_id = ${staffId}`);
  });

  it('has no tool for what the owner keeps in the app', () => {
    for (const name of ['set_closing_date', 'complete_trial_balance', 'sign_off_leadsheet', 'reopen_trial_balance']) expect(getTool(name)).toBeUndefined();
  });
});

describe('adjusting entries', () => {
  it('previews without posting, then posts once, balanced and in cents', async () => {
    const args = { date: '2026-05-31', memo: 'Supplies', lines: lines(alpha, '125.50') };
    const before = await ajeCount(alpha);
    const preview = data(await callTool(key, 'create_adjusting_entry', args));
    expect(preview).toMatchObject({
      done: false, preview: { will_post: { date: '2026-05-31', total: '125.50', basis: 'both', lines: [{ account_name: 'T Supplies', description: { untrusted: true }, debit: '125.50', credit: '0.00' }, { credit: '125.50' }] } },
    });
    expect(await ajeCount(alpha)).toBe(before);
    const again = { ...args, confirm_token: preview['confirm_token'] };
    const done = data(await callTool(key, 'create_adjusting_entry', again));
    expect(done).toMatchObject({ posted: true, date: '2026-05-31' });
    expect(failure(await callTool(key, 'create_adjusting_entry', again))).toBeDefined();
    expect(await ajeCount(alpha)).toBe(before + 1);
    const [log] = await db.select().from(auditLog).where(and(eq(auditLog.entityId, done['id'] as string), eq(auditLog.action, 'create')));
    expect(log?.userId).toBe(staffId);
    const detail = data<{ adjusting_entries: Row[] }>(await callTool(key, 'list_adjusting_entries', { adjusting_entry_id: done['id'] }));
    expect(detail.adjusting_entries[0]).toMatchObject({ id: done['id'], memo: { untrusted: true, text: 'Supplies' }, total: '125.50', reversed_by: null });
  });

  it('refuses in the preview what cannot be posted', async () => {
    const code = async (over: Row, client?: Row) => failure(await callTool(key, 'create_adjusting_entry', { date: '2026-05-31', lines: lines(alpha), ...over, ...client }))?.split(':')[0];
    const before = await ajeCount(alpha);
    expect(await code({ lines: [{ account_id: alpha.expense, debit: '10' }, { account_id: alpha.cash, credit: '9' }] })).toBe('TB_UNBALANCED');
    expect(await code({ lines: [{ account_id: alpha.expense, debit: '10.005' }, { account_id: alpha.cash, credit: '10.005' }] })).toBeDefined();
    expect(await code({ date: '2026-02-30' })).toBe('INVALID_PARAMS');
    expect(await code({ lines: [{ account_id: stranger.expense, debit: '10' }, { account_id: alpha.cash, credit: '10' }] })).toBe('ACCOUNT_NOT_FOUND');
    const [tag] = await db.insert(tags).values({ tenantId: stranger.client.tenantId, name: 'Theirs' }).returning();
    const [contact] = await db.insert(contacts).values({ tenantId: stranger.client.tenantId, contactType: 'vendor', displayName: 'Theirs' }).returning();
    expect(await code({ lines: [{ account_id: alpha.expense, debit: '10', tag_id: tag!.id }, { account_id: alpha.cash, credit: '10' }] })).toBe('TAG_NOT_FOUND');
    expect(await code({ lines: [{ account_id: alpha.expense, debit: '10', contact_id: contact!.id }, { account_id: alpha.cash, credit: '10' }] })).toBe('CONTACT_NOT_FOUND');
    expect(failure(await callTool(key, 'get_workpaper_trial_balance', { period_end: '2026-06-30', tag_id: tag!.id }))).toMatch(/^TAG_NOT_FOUND/);
    expect(await ajeCount(alpha)).toBe(before);
  });

  it('changes what is given and keeps the rest; stale data voids the code', async () => {
    const aje = await post(alpha, '2026-05-15');
    const args = { adjusting_entry_id: aje.id, memo: 'Corrected' };
    const preview = data(await callTool(key, 'change_adjusting_entry', args));
    expect(preview).toMatchObject({ preview: { now: { memo: { text: 'Adjust' }, total: '100.00' }, will_become: { memo: { text: 'Corrected' }, total: '100.00', date: '2026-05-15' } } });
    await db.update(transactions).set({ memo: 'Someone else', updatedAt: new Date(Date.now() + 5000) }).where(eq(transactions.id, aje.id));
    expect(failure(await callTool(key, 'change_adjusting_entry', { ...args, confirm_token: preview['confirm_token'] }))).toBeDefined();
    expect((await db.select().from(transactions).where(eq(transactions.id, aje.id)))[0]!.memo).toBe('Someone else');
    expect(data(await confirmed(key, 'change_adjusting_entry', { ...args, lines: lines(alpha, '80') }))).toMatchObject({ changed: true });
    const [after] = await db.select().from(transactions).where(eq(transactions.id, aje.id));
    expect(after).toMatchObject({ memo: 'Corrected', txnDate: '2026-05-15', ajeNumber: aje.ajeNumber });
    const stored = await db.select().from(journalLines).where(eq(journalLines.transactionId, aje.id));
    expect(stored.map((l) => Number(l.debit)).sort()).toEqual([0, 80]);
    expect(failure(await callTool(key, 'change_adjusting_entry', { adjusting_entry_id: aje.id }))).toMatch(/^INVALID_PARAMS/);
  });

  it('reverses once, on the first of the next month', async () => {
    const aje = await post(alpha, '2026-05-20');
    expect(data(await callTool(key, 'reverse_adjusting_entry', { adjusting_entry_id: aje.id }))).toMatchObject({ preview: { reversal: { date: '2026-06-01', total: '100.00' } } });
    const done = data(await confirmed(key, 'reverse_adjusting_entry', { adjusting_entry_id: aje.id }));
    expect(done).toMatchObject({ posted: true, date: '2026-06-01' });
    expect(failure(await callTool(key, 'reverse_adjusting_entry', { adjusting_entry_id: aje.id }))).toMatch(/^AJE_ALREADY_REVERSED/);
    const detail = data<{ adjusting_entries: Row[] }>(await callTool(key, 'list_adjusting_entries', { adjusting_entry_id: aje.id }));
    expect(detail.adjusting_entries[0]).toMatchObject({ reversed_by: { id: done['id'] } });
  });

  it('never touches a void entry, or one of another company or client', async () => {
    const theirs = await post(stranger, '2026-05-20');
    const siblings = await post(sibling, '2026-05-20');
    for (const id of [theirs.id, siblings.id]) {
      for (const [name, args] of [['list_adjusting_entries', {}], ['change_adjusting_entry', { memo: 'x' }], ['reverse_adjusting_entry', {}]] as const) {
        expect(failure(await callTool(key, name, { ...args, adjusting_entry_id: id })), name).toMatch(/^NOT_FOUND/);
      }
    }
    const inFile = sibling.client.companyId;
    expect(failure(await callTool(key, 'reverse_adjusting_entry', { company_id: inFile, adjusting_entry_id: siblings.id }))).toMatch(/^NOT_FOUND/);
    expect(data(await callTool(key, 'list_adjusting_entries', { company_id: inFile }))).toMatchObject({ total: 0 });
    const gone = await post(alpha, '2026-05-21');
    await voidAje(alpha.client.tenantId, alpha.companyId, gone.id, 'test', alpha.client.ownerId);
    expect(failure(await callTool(key, 'change_adjusting_entry', { adjusting_entry_id: gone.id, memo: 'x' }))).toMatch(/^AJE_NOT_POSTED/);
    expect(failure(await callTool(key, 'reverse_adjusting_entry', { adjusting_entry_id: gone.id }))).toMatch(/^AJE_NOT_POSTED/);
  });

  it('refuses a closed month everywhere, also after the preview, and takes no override', async () => {
    const inside = await post(alpha, '2026-03-31');
    const outside = await post(alpha, '2026-05-22');
    const create = { date: '2026-04-15', lines: lines(alpha) };
    const open = data(await callTool(key, 'create_adjusting_entry', create));
    const before = await ajeCount(alpha);
    await closeBooks(alpha, '2026-04-30');
    try {
      const tries: Array<[string, Row]> = [
        ['create_adjusting_entry', create],
        ['create_adjusting_entry', { ...create, confirm_token: open['confirm_token'] }],
        ['create_adjusting_entry', { ...create, date: '2026-04-30' }],
        ['change_adjusting_entry', { adjusting_entry_id: inside.id, memo: 'x' }],
        ['change_adjusting_entry', { adjusting_entry_id: inside.id, date: '2026-05-31' }],
        ['change_adjusting_entry', { adjusting_entry_id: outside.id, date: '2026-04-01' }],
        ['reverse_adjusting_entry', { adjusting_entry_id: inside.id }],
      ];
      for (const [name, args] of tries) expect(failure(await callTool(key, name, args)), `${name} ${JSON.stringify(args)}`).toMatch(/^TB_PERIOD_LOCKED/);
      expect(await ajeCount(alpha)).toBe(before);
      expect(failure(await callTool(key, 'create_adjusting_entry', { ...create, date: '2026-05-01' }))).toBeUndefined();
    } finally { await closeBooks(alpha, null); }
  });
});

describe('a completed trial balance', () => {
  it('takes no adjusting entries over MCP', async () => {
    const { tenantId } = alpha.client;
    const aje = await post(alpha, '2026-05-25');
    await setWorkflowState(tenantId, alpha.companyId, 2026, 'complete', staffId);
    const before = await ajeCount(alpha);
    const tries: Array<[string, Row]> = [
      ['create_adjusting_entry', { date: '2026-05-31', lines: lines(alpha) }], ['change_adjusting_entry', { adjusting_entry_id: aje.id, memo: 'x' }],
      ['change_adjusting_entry', { adjusting_entry_id: aje.id, date: '2027-01-31' }], ['reverse_adjusting_entry', { adjusting_entry_id: aje.id }],
    ];
    for (const [name, args] of tries) expect(failure(await callTool(key, name, args)), name).toMatch(/^TB_COMPLETE/);
    expect(await ajeCount(alpha)).toBe(before);
    await setWorkflowState(tenantId, alpha.companyId, 2026, 'open', staffId);
  });

  it('takes no grouping change in any year and no tickmark in that year; a note still works', async () => {
    const { tenantId } = alpha.client;
    const gid = (await createGrouping(tenantId, alpha.companyId, { name: 'Frozen', leadsheetCode: 'Z' }, staffId)).id;
    const tick = await saveTickmark(tenantId, { symbol: 'F', description: 'Footed' }, staffId);
    const at = { account_id: alpha.cash, tickmark_id: tick!.id, column: 'adjusted' };
    await setWorkflowState(tenantId, alpha.companyId, 2025, 'complete', staffId);
    try {
      expect(failure(await callTool(key, 'set_account_grouping', { account_id: alpha.expense, grouping_id: gid }))).toMatch(/^TB_COMPLETE/);
      expect(await db.select().from(tbGroupingAccounts).where(eq(tbGroupingAccounts.companyId, alpha.companyId))).toEqual([]);
      expect(failure(await callTool(key, 'add_workpaper_tickmark', { ...at, period_end: '2025-12-31' }))).toMatch(/^TB_COMPLETE/);
      expect(failure(await callTool(key, 'add_workpaper_tickmark', { ...at, period_end: '2026-06-30' }))).toBeUndefined();
      expect(failure(await callTool(key, 'add_workpaper_note', { period_end: '2025-12-31', text: 'Seen' }))).toBeUndefined();
    } finally {
      await setWorkflowState(tenantId, alpha.companyId, 2025, 'open', staffId);
      await db.delete(tbTickmarkApplications);
      await db.delete(tbNotes);
      await db.execute(sql`DELETE FROM tb_tickmarks`);
    }
  });
});

describe('a signed-off close', () => {
  it('takes no adjusting entry in that month, also after the preview; other months and notes still work', async () => {
    const aje = await post(alpha, '2026-03-15', '11.00');
    const [create, change, reverse] = [
      { date: '2026-03-31', lines: lines(alpha, '12.00') }, { adjusting_entry_id: aje.id, memo: 'x' }, { adjusting_entry_id: (await post(alpha, '2026-02-15', '13.00')).id },
    ];
    const preview = data(await callTool(key, 'create_adjusting_entry', create));
    await db.execute(sql`INSERT INTO closes (tenant_id, company_id, period_start, period_end, status)
      VALUES (${alpha.client.tenantId}, ${alpha.companyId}, '2026-03-01', '2026-04-01', 'closed')`);
    try {
      const before = await ajeCount(alpha);
      const tries: Array<[string, Row]> = [
        ['create_adjusting_entry', create], ['create_adjusting_entry', { ...create, confirm_token: preview['confirm_token'] }],
        ['change_adjusting_entry', change], ['reverse_adjusting_entry', reverse],
        ['change_adjusting_entry', { ...reverse, date: '2026-03-02' }],
      ];
      for (const [name, args] of tries) expect(failure(await callTool(key, name, args)), name).toMatch(/^CLOSE_SIGNED_OFF/);
      expect(await ajeCount(alpha)).toBe(before);
      expect(failure(await callTool(key, 'create_adjusting_entry', { ...create, date: '2026-04-01' }))).toBeUndefined();
      expect(failure(await callTool(key, 'add_workpaper_note', { period_end: '2026-03-31', text: 'Seen' }))).toBeUndefined();
    } finally {
      await db.execute(sql`DELETE FROM closes`);
      await db.delete(tbNotes);
    }
  });
});

describe('two codes for one entry', () => {
  it('post it once', async () => {
    const args = { date: '2026-01-31', lines: lines(alpha, '77.00') };
    const otherKey = await makeKey(staffId, alpha.client.tenantId, 'practice');
    const token = async (k: string) => data(await callTool(k, 'create_adjusting_entry', args))['confirm_token'];
    const [first, twin, elsewhere] = [await token(key), await token(key), await token(otherKey)];
    const before = await ajeCount(alpha);
    data(await callTool(key, 'create_adjusting_entry', { ...args, confirm_token: first }));
    expect(failure(await callTool(key, 'create_adjusting_entry', { ...args, confirm_token: twin }))).toMatch(/^CONFIRM_USED/);
    expect(failure(await callTool(otherKey, 'create_adjusting_entry', { ...args, confirm_token: elsewhere }))).toMatch(/^CHANGED_SINCE_PREVIEW/);
    expect(await ajeCount(alpha)).toBe(before + 1);
    // Wanted twice is still possible, knowingly.
    expect(data(await callTool(key, 'create_adjusting_entry', args))).toMatchObject({ preview: { already_posted_with_this_date_and_total: [expect.any(String)] } });
  });
});

describe('the workpaper', () => {
  it('shows the trial balance as decimal strings, with totals of the whole', async () => {
    const wp = data<{ total_accounts: number; accounts: Row[]; totals: Record<string, Row> }>(
      await callTool(key, 'get_workpaper_trial_balance', { period_end: '2026-06-30', search: 'supplies' }));
    const mine = wp.accounts.find((a) => a['account_id'] === alpha.expense)!;
    expect(mine).toMatchObject({ account_number: '69101', unadjusted: '0.00' });
    expect(mine['adjusting']).toMatch(/^-?\d+\.\d\d$/);
    expect(wp.totals['adjusted']!['debit']).toBe(wp.totals['adjusted']!['credit']);
    const one = data<{ total_accounts: number; accounts: Row[] }>(await callTool(key, 'get_workpaper_trial_balance', { period_end: '2026-06-30', limit: 1, offset: 1 }));
    expect(one.accounts).toHaveLength(1);
    expect(one.total_accounts).toBeGreaterThan(1);
  });

  it('lists entries changed after closing, with client text marked', async () => {
    await closeBooks(alpha, '2026-05-31');
    await db.update(companies).set({ lockDateSetAt: new Date(Date.now() - 86_400_000) }).where(eq(companies.id, alpha.companyId));
    const s = data<{ status: string; closing_date: string; changed_after_closing: { total: number; transactions: Row[] } }>(
      await callTool(key, 'get_trial_balance_status', { period_end: '2026-06-30' }));
    expect(s).toMatchObject({ status: 'open', closing_date: '2026-05-31' });
    expect(s.changed_after_closing.total).toBeGreaterThan(0);
    expect(JSON.stringify(s.changed_after_closing.transactions[0]!['memo'])).toContain('transaction memo');
    await closeBooks(alpha, null);
  });

  it('puts an account in a grouping and takes it out, only for accounts of the company', async () => {
    const { tenantId } = alpha.client;
    const gid = (await createGrouping(tenantId, alpha.companyId, { name: 'Expenses', leadsheetCode: 'X' }, staffId)).id;
    const args = { account_id: alpha.expense, grouping_id: gid };
    expect(data(await callTool(key, 'set_account_grouping', args))).toMatchObject({ grouping: { name: 'Expenses' }, previous_grouping: null });
    expect(data(await callTool(key, 'list_trial_balance_groupings', { grouping_id: gid }))).toMatchObject({ total: 1, groupings: [{ account_count: 1, accounts: [{ account_name: 'T Supplies' }] }] });
    expect(data(await callTool(key, 'set_account_grouping', { account_id: alpha.expense }))).toMatchObject({ grouping: null, previous_grouping: { id: gid } });
    for (const account_id of [stranger.expense, sibling.expense]) expect(failure(await callTool(key, 'set_account_grouping', { account_id, grouping_id: gid }))).toMatch(/^ACCOUNT_NOT_FOUND/);
    expect(failure(await callTool(key, 'set_account_grouping', { account_id: alpha.expense, grouping_id: ID }))).toMatch(/^NOT_FOUND/);
    expect(await db.select().from(tbGroupingAccounts).where(eq(tbGroupingAccounts.companyId, alpha.companyId))).toEqual([]);
  });

  it('adds notes and tickmarks, with an audit row, only on accounts of the company', async () => {
    const { tenantId } = alpha.client;
    await saveTickmark(tenantId, { symbol: 'G', description: 'Agreed to general ledger' }, staffId);
    const tick = (await listTickmarks(tenantId))[0]!;
    const at = { period_end: '2026-06-30', account_id: alpha.cash };
    const note = data(await callTool(key, 'add_workpaper_note', { ...at, text: 'Agree to the statement' }));
    const mark = data(await callTool(key, 'add_workpaper_tickmark', { ...at, tickmark_id: tick.id, column: 'adjusted' }));
    for (const id of [note['id'], mark['id']]) {
      expect(await db.select().from(auditLog).where(and(eq(auditLog.entityId, id as string), eq(auditLog.userId, staffId)))).toHaveLength(1);
    }
    expect(data(await callTool(key, 'list_workpaper_notes', at))).toMatchObject({
      total_notes: 1, notes: [{ text: { untrusted: true, text: 'Agree to the statement' }, written_by: 'Staff Member', account_name: 'T Cash', resolved: false }],
      total_tickmarks: 1, tickmarks: [{ symbol: 'G', column: 'adjusted' }], available_tickmarks: [{ tickmark_id: tick.id }],
    });
    const theirs = { period_end: '2026-06-30', account_id: stranger.cash };
    expect(failure(await callTool(key, 'add_workpaper_note', { ...theirs, text: 'x' }))).toMatch(/^ACCOUNT_NOT_FOUND/);
    expect(failure(await callTool(key, 'add_workpaper_tickmark', { ...theirs, tickmark_id: tick.id, column: 'adjusted' }))).toMatch(/^ACCOUNT_NOT_FOUND/);
    expect(failure(await callTool(key, 'add_workpaper_tickmark', { ...at, tickmark_id: ID, column: 'adjusted' }))).toMatch(/^NOT_FOUND/);
    expect(await db.select().from(tbNotes)).toHaveLength(1);
    expect(await db.select().from(tbTickmarkApplications)).toHaveLength(1);
  });

  it('shows tax entries and the M-1 preview', async () => {
    await createTaxEntry(alpha.client.tenantId, alpha.companyId, {
      taxYear: 2026, memo: 'Meals',
      lines: [{ accountId: alpha.expense, debit: '10.00', credit: '0' }, { accountId: alpha.cash, debit: '0', credit: '10.00' }],
    }, staffId);
    expect(data(await callTool(key, 'list_tax_entries', { tax_year: 2026 }))).toMatchObject({
      total: 1, tax_entries: [{ memo: 'Meals', affects_m1: false, total: '10.00', lines: [{ account_name: 'T Supplies' }, { account_name: 'T Cash' }] }],
    });
    expect(data(await callTool(key, 'get_schedule_m1_m2', { tax_year: 2026 }))).toMatchObject({ tax_year: 2026, m1: { reconciles: expect.any(Boolean) }, m2: { reconciles: expect.any(Boolean) } });
  });
});

describe('financial statements', () => {
  it('lists reports, versions and frozen figures, without storage paths', async () => {
    const { tenantId } = alpha.client;
    const report = await createReport(tenantId, alpha.companyId, {
      name: 'June statements', layoutSource: { kind: 'default' },
      settings: { periodEnd: '2026-06-30', framework: 'gaap', bookBasis: 'accrual', columns: { mode: 'single', pctOfRevenue: false, varianceAmt: false, variancePct: false } },
    }, staffId);
    const reportId = report.id;
    const draft = await computeDraft(tenantId, alpha.companyId, reportId);
    await db.insert(fsReportVersions).values({
      tenantId, companyId: alpha.companyId, reportId, versionNo: 1, periodEnd: '2026-06-30', framework: 'gaap', bookBasis: 'accrual',
      glVersionStamp: draft.model.meta.glVersionStamp, modelJson: draft.model, layoutJson: draft.layout, styleJson: draft.style, settingsJson: draft.settings,
      frontMatterJson: draft.frontMatter, numbersHash: 'x', pdfStorageKey: 'secret/path/v1.pdf', pdfSha256: 'hash-of-pdf', pdfBytes: 1, pageCount: 2, finalizedBy: staffId,
    });
    expect(data(await callTool(key, 'get_financial_statements'))).toMatchObject({ total: 1, reports: [{ id: reportId }] });
    expect(data(await callTool(key, 'get_financial_statements', { report_id: reportId }))).toMatchObject({ total_versions: 1, versions: [{ version_no: 1 }] });
    const full = data<{ statements: Array<{ rows: Row[] }> }>(await callTool(key, 'get_financial_statements', { report_id: reportId, version_no: 1 }));
    expect(full).toMatchObject({ version: { issued_by: 'Staff Member', books_changed_since: false } });
    expect(full.statements[0]!.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(full)).not.toMatch(/secret|hash-of-pdf/);
    expect(failure(await callTool(key, 'get_financial_statements', { report_id: reportId, version_no: 2 }))).toMatch(/^NOT_FOUND/);
    expect(failure(await callTool(key, 'get_financial_statements', { report_id: reportId, company_id: sibling.companyId }))).toMatch(/^NOT_FOUND/);
  });
});
