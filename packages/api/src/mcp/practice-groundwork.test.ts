// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The shared machinery of the Practice tools: the one-time code, the daily
// limits, signed-in-only tools and the cross-client read. Uses tools
// registered here only, so the rules are tested apart from any real tool.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
import { db, pool } from '../db/index.js';
import { companies, mcpConfirmations, mcpDailyCounts, mcpRequestLog } from '../db/schema/index.js';
import { setFlag } from '../services/feature-flags.service.js';
import { readAcrossClients, type AcrossClientsResult } from './across-clients.js';
import { reserveOne } from './daily-cap.js';
import {
  CLIENT_SENDS, NEW_CLIENTS, McpToolError, optInt, practiceSendingTool, practiceTool, practiceTwoStepTool, text, userTool, userTwoStepTool,
} from './registry.js';
import { untrusted } from './untrusted.js';
import {
  addCompany, callTool, cleanMcpDb, data, failure, grant, makeClient, makeKey, makeOAuthToken, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';

interface Shown { done: boolean; preview: unknown; confirm_token: string; recipient_contact_id?: string }

const CONTACT = '11111111-1111-4111-8111-111111111111';
const ran: string[] = [];
let amount = '10.00';
let hidden = 'v1';
let breakRun: Error | null = null;

const flags = ['CLOSE_REVIEW_V1'] as const;
practiceTwoStepTool('test_post', {
  title: 'Post', description: 'Test.', input: { memo: text('Memo'), count: optInt('Count', 9) }, resource: 'transactions', flags, simpleMode: null,
  preview: async (p) => ({ show: { memo: p.memo, amount }, state: { hidden } }),
  handler: async (p) => {
    if (breakRun) throw breakRun;
    ran.push(p.memo);
    expect(p).not.toHaveProperty('confirm_token');
    return { posted: p.memo };
  },
});
practiceSendingTool('test_send', {
  title: 'Send', description: 'Test.', input: { memo: text('Memo') }, resource: 'contacts', flags, simpleMode: null,
  recipient: async () => CONTACT,
  preview: async (p) => ({ show: { memo: p.memo } }),
  handler: async (p) => {
    if (breakRun) throw breakRun;
    ran.push(p.memo);
    return { sent: true };
  },
});
practiceTool('test_owner_only', {
  title: 'Owner', description: 'Test.', input: {}, mode: 'write', resource: 'banking', flags: [], simpleMode: null,
  roles: { allow: ['owner'], superAdmin: true },
  check: async () => { if (hidden === 'refuse') throw new McpToolError('TEST_CHECK', 'no'); },
  handler: async () => ({ ok: true }),
});
userTwoStepTool('test_new_client', {
  title: 'New client', description: 'Test.', input: { name: text('Name') }, scope: 'practice', signedInOnly: true, cap: NEW_CLIENTS,
  preview: async (p) => ({ show: { name: p.name } }),
  handler: async (p) => { ran.push(p.name); return { created: p.name }; },
});
userTool('test_across', {
  title: 'Across', description: 'Test.', input: { offset: optInt('Offset', 100), limit: optInt('Limit', 25) }, scope: 'practice_read', readOnly: true,
  handler: (p, session) => readAcrossClients(session, {
    toolName: 'test_across', scope: 'practice_read', access: { resources: ['banking'], action: 'read' }, guards: { flags }, offset: p.offset, limit: p.limit,
  }, async (c) => ({ tenant: c.tenantId })),
});

let alpha: TestClient;
let bravo: TestClient;
let staffId = '';
let key = '';

beforeAll(async () => {
  await cleanMcpDb();
  await setUpSystem();
  alpha = await makeClient('Alpha', flags);
  bravo = await makeClient('Bravo', flags);
  staffId = await makeStaff(alpha);
  await grant(staffId, bravo, 'accountant');
  key = await makeKey(staffId, alpha.tenantId, 'practice');
}, 60_000);

beforeEach(async () => {
  ran.length = 0;
  amount = '10.00';
  hidden = 'v1';
  breakRun = null;
  await db.delete(mcpDailyCounts);
  await db.delete(mcpRequestLog);
});

afterAll(async () => {
  await cleanMcpDb();
  await pool.end();
});

const post = (args: Record<string, unknown>, token = key, name = 'test_post') => callTool(token, name, { company_id: alpha.companyId, ...args });
const preview = async (args: Record<string, unknown>, token = key, name = 'test_post') => data<Shown>(await post(args, token, name));

describe('two-step confirmation', () => {
  it('previews first and changes nothing, then runs once with the code', async () => {
    const seen = await preview({ memo: 'a' });
    expect(seen).toMatchObject({ done: false, preview: { memo: 'a', amount: '10.00' } });
    expect(ran).toEqual([]);
    expect(data(await post({ memo: 'a', confirm_token: seen.confirm_token }))).toEqual({ posted: 'a' });
    expect(ran).toEqual(['a']);
    expect(failure(await post({ memo: 'a', confirm_token: seen.confirm_token }))).toMatch(/^CONFIRM_USED/);
    expect(ran).toEqual(['a']);
  });

  it('keeps the code out of the database and the request log', async () => {
    const seen = await preview({ memo: 'secret' });
    await post({ memo: 'secret', confirm_token: seen.confirm_token });
    await post({ memo: 'other', confirm_token: seen.confirm_token });
    const stored = JSON.stringify([await db.select().from(mcpConfirmations), await db.select().from(mcpRequestLog)]);
    expect(stored).not.toContain(seen.confirm_token);
    expect(stored).not.toContain(seen.confirm_token.slice(4, 24));
    expect(stored).toContain('[REDACTED]');
    expect(stored).toContain('Preview shown, confirmation code issued');
  });

  it('is bound to the arguments, client, tool, credential and person, and a wrong call does not spend it', async () => {
    const { confirm_token } = await preview({ memo: 'a', count: 2 });
    const right = { memo: 'a', count: 2, confirm_token };
    expect(failure(await post({ ...right, memo: 'b' }))).toMatch(/^CONFIRM_MISMATCH/);
    expect(failure(await post({ ...right, count: 3 }))).toMatch(/^CONFIRM_MISMATCH/);
    expect(failure(await post({ ...right, company_id: bravo.companyId }))).toMatch(/^CONFIRM_MISMATCH/);
    expect(failure(await post({ memo: 'a', confirm_token }, key, 'test_send'))).toMatch(/^CONFIRM_MISMATCH/);
    expect(failure(await post(right, await makeKey(staffId, alpha.tenantId, 'practice')))).toMatch(/^CONFIRM_INVALID/);
    expect(failure(await post(right, await makeKey(alpha.ownerId, alpha.tenantId, 'all')))).toMatch(/^CONFIRM_INVALID/);
    // An empty code is a first call: a preview, never a run.
    expect(await preview({ ...right, confirm_token: '' })).toMatchObject({ done: false });
    expect(ran).toEqual([]);
    // The same call written differently: a number as text.
    expect(data(await post({ ...right, count: '2' }))).toEqual({ posted: 'a' });
  });

  it('naming the client on one call only is still the same call', async () => {
    const soloId = await makeStaff(alpha);
    const solo = await makeKey(soloId, alpha.tenantId, 'practice');
    const seen = data<Shown>(await callTool(solo, 'test_post', { memo: 'a' }));
    expect(data(await post({ memo: 'a', confirm_token: seen.confirm_token }, solo))).toEqual({ posted: 'a' });
  });

  it('two confirms at once run it once', async () => {
    const { confirm_token } = await preview({ memo: 'race' });
    const answers = await Promise.all([1, 2, 3, 4].map(() => post({ memo: 'race', confirm_token })));
    expect(answers.filter((a) => !failure(a))).toHaveLength(1);
    expect(ran).toEqual(['race']);
  });

  it('expires', async () => {
    const { confirm_token } = await preview({ memo: 'late' });
    await db.execute(sql`UPDATE mcp_confirmations SET expires_at = now() - interval '1 second' WHERE used_at IS NULL`);
    expect(failure(await post({ memo: 'late', confirm_token }))).toMatch(/^CONFIRM_EXPIRED/);
    expect(ran).toEqual([]);
  });

  it('refuses when what was previewed changed, shown or not', async () => {
    for (const change of [() => { amount = '99.00'; }, () => { hidden = 'v2'; }]) {
      const { confirm_token } = await preview({ memo: 'x' });
      change();
      expect(failure(await post({ memo: 'x', confirm_token }))).toMatch(/^CHANGED_SINCE_PREVIEW/);
    }
    expect(ran).toEqual([]);
  });

  it('a failed run spends the code and never claims nothing happened', async () => {
    const { confirm_token } = await preview({ memo: 'x' });
    breakRun = new Error('disk on fire');
    const failed = failure(await post({ memo: 'x', confirm_token }));
    expect(failed).toMatch(/^INTERNAL_ERROR.*may have happened/);
    expect(failed).not.toContain('disk');
    breakRun = null;
    expect(failure(await post({ memo: 'x', confirm_token }))).toMatch(/^CONFIRM_USED/);
  });

  it('checks the guards again at the confirmation', async () => {
    const { confirm_token } = await preview({ memo: 'x' });
    await setFlag(alpha.tenantId, 'CLOSE_REVIEW_V1', { enabled: false });
    expect(failure(await post({ memo: 'x', confirm_token }))).toMatch(/^FEATURE_OFF/);
    await setFlag(alpha.tenantId, 'CLOSE_REVIEW_V1', { enabled: true });
    expect(ran).toEqual([]);
  });
});

describe('daily limit on messages to clients', () => {
  const used = (n: number, companyId = alpha.companyId, tenantId = alpha.tenantId) => db.execute(sql`
    INSERT INTO mcp_daily_counts (user_id, tenant_id, company_id, purpose, day, count)
    VALUES (${staffId}, ${tenantId}, ${companyId}, 'client_send', (now() AT TIME ZONE 'UTC')::date, ${n})`);
  const count = async () => (await db.select().from(mcpDailyCounts).where(eq(mcpDailyCounts.companyId, alpha.companyId)))[0]?.count ?? 0;

  it('names the one contact and counts the send, not the preview', async () => {
    const seen = await preview({ memo: 'hi' }, key, 'test_send');
    expect(seen.recipient_contact_id).toBe(CONTACT);
    expect(await count()).toBe(0);
    expect(data(await post({ memo: 'hi', confirm_token: seen.confirm_token }, key, 'test_send'))).toEqual({ sent: true });
    expect(await count()).toBe(1);
  });

  it('counts a send that failed', async () => {
    const { confirm_token } = await preview({ memo: 'hi' }, key, 'test_send');
    breakRun = new Error('smtp');
    await post({ memo: 'hi', confirm_token }, key, 'test_send');
    expect(await count()).toBe(1);
  });

  it('refuses at the preview and at the confirmation, across credentials, per company', async () => {
    const seen = await preview({ memo: 'hi' }, key, 'test_send');
    await used(25);
    expect(failure(await post({ memo: 'hi', confirm_token: seen.confirm_token }, key, 'test_send'))).toMatch(/^DAILY_LIMIT_REACHED.*25/);
    expect(failure(await post({ memo: 'hi' }, await makeKey(staffId, alpha.tenantId, 'practice'), 'test_send'))).toMatch(/^DAILY_LIMIT_REACHED/);
    expect(ran).toEqual([]);
    expect(await preview({ company_id: bravo.companyId, memo: 'hi' }, key, 'test_send')).toMatchObject({ done: false });
    // Yesterday's count does not matter.
    await db.execute(sql`UPDATE mcp_daily_counts SET day = day - 1`);
    expect(await preview({ memo: 'hi' }, key, 'test_send')).toMatchObject({ done: false });
  });

  it('parallel sends cannot pass the limit together', async () => {
    await used(23);
    const who = { userId: staffId, client: alpha };
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => reserveOne(CLIENT_SENDS, who)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(await count()).toBe(25);
  });
});

describe('tools that run in no client', () => {
  it('signed-in only: an API key is refused, a connected app goes through both steps', async () => {
    const full = await makeKey(staffId, alpha.tenantId, 'all');
    expect(failure(await callTool(full, 'test_new_client', { name: 'N' }))).toMatch(/^SIGN_IN_REQUIRED/);
    const token = await makeOAuthToken(staffId, 'read,practice_read,practice');
    const seen = data<Shown>(await callTool(token, 'test_new_client', { name: 'N' }));
    expect(ran).toEqual([]);
    expect(data(await callTool(token, 'test_new_client', { name: 'N', confirm_token: seen.confirm_token }))).toEqual({ created: 'N' });
    const [row] = await db.select().from(mcpDailyCounts);
    expect(row).toMatchObject({ purpose: 'new_client', companyId: null, tenantId: null, count: 1 });
    // Another person's sign-in cannot use the code.
    const next = data<Shown>(await callTool(token, 'test_new_client', { name: 'M' }));
    const other = await makeOAuthToken(alpha.ownerId, 'practice');
    expect(failure(await callTool(other, 'test_new_client', { name: 'M', confirm_token: next.confirm_token }))).toMatch(/^CONFIRM_INVALID/);
  });

  it('has its own limit of 10 a day per person, race-safe without a company', async () => {
    const results = await Promise.allSettled(Array.from({ length: 13 }, () => reserveOne(NEW_CLIENTS, { userId: staffId, client: null })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    const token = await makeOAuthToken(staffId, 'practice');
    expect(failure(await callTool(token, 'test_new_client', { name: 'N' }))).toMatch(/^DAILY_LIMIT_REACHED.*10/);
  });

  it('an OAuth token holding "all" from long ago does not get Practice', async () => {
    const token = await makeOAuthToken(staffId, 'all');
    expect(failure(await callTool(token, 'test_new_client', { name: 'N' }))).toMatch(/^SCOPE_DENIED/);
    expect(failure(await callTool(token, 'list_accounts', { company_id: alpha.companyId }))).toBeUndefined();
  });
});

describe('declared guards', () => {
  it('checks the role and the tool\'s own rule', async () => {
    expect(failure(await callTool(key, 'test_owner_only', { company_id: alpha.companyId }))).toMatch(/^ROLE_REQUIRED/);
    const owner = await makeKey(alpha.ownerId, alpha.tenantId, 'all');
    expect(failure(await callTool(owner, 'test_owner_only'))).toBeUndefined();
    hidden = 'refuse';
    expect(failure(await callTool(owner, 'test_owner_only'))).toMatch(/^TEST_CHECK/);
  });

  it('a view-only Practice scope cannot change anything', async () => {
    const view = await makeKey(staffId, alpha.tenantId, 'practice_read');
    expect(failure(await post({ memo: 'x' }, view))).toMatch(/^SCOPE_DENIED/);
  });
});

describe('reading across clients', () => {
  type Result = AcrossClientsResult<{ tenant: string }>;

  it('returns the clients that pass, names the others with the reason, and logs each one included', async () => {
    const userId = await makeStaff(alpha);
    const [flagOff, mcpOff, readOnly, noConsent, hiddenCo] = [
      await makeClient('FlagOff', []), await makeClient('McpOff', flags), await makeClient('ReadOnly', flags),
      await makeClient('NoConsent', flags), await makeClient('Unreachable', flags),
    ];
    await setFlag(flagOff.tenantId, 'CLOSE_REVIEW_V1', { enabled: false });
    for (const [c, role] of [[flagOff, 'accountant'], [mcpOff, 'accountant'], [readOnly, 'readonly'], [noConsent, 'accountant']] as const) await grant(userId, c, role);
    // MCP is off for the whole file while a sibling company has it off.
    const sibling = await addCompany(mcpOff, 'McpOff Sibling');
    await db.update(companies).set({ mcpEnabled: false }).where(eq(companies.id, sibling));
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, noConsent.companyId));

    const result = data<Result>(await callTool(await makeKey(userId, alpha.tenantId, 'practice_read'), 'test_across'));
    expect(result.included).toEqual([{ company_id: alpha.companyId, company_name: 'Alpha Co', data: { tenant: alpha.tenantId } }]);
    expect(Object.fromEntries(result.excluded.map((e) => [e.company_name, e.code]))).toEqual({
      'FlagOff Co': 'FEATURE_OFF', 'McpOff Co': 'MCP_DISABLED', 'McpOff Sibling': 'MCP_DISABLED',
      'NoConsent Co': 'AI_NOT_OPTED_IN', 'ReadOnly Co': 'PRACTICE_STAFF_ONLY',
    });
    expect(JSON.stringify(result)).not.toContain(hiddenCo.name);
    expect(result).toMatchObject({ total: 6, next_offset: null, not_covered_by_key: 0 });
    const rows = await db.select().from(mcpRequestLog).where(eq(mcpRequestLog.userId, userId));
    expect(rows.filter((r) => r.companyId).map((r) => r.companyId)).toEqual([alpha.companyId]);
    expect(rows.find((r) => r.companyId)?.ipAddress).toBe('127.0.0.1');
  });

  it('pages, and a key limited to one client learns nothing about the others but their number', async () => {
    const first = data<Result>(await callTool(key, 'test_across', { limit: 1 }));
    expect(first).toMatchObject({ total: 2, next_offset: 1, included: [{ company_name: 'Alpha Co' }] });
    expect(data<Result>(await callTool(key, 'test_across', { limit: 1, offset: 1 }))).toMatchObject({ next_offset: null, included: [{ company_name: 'Bravo Co' }] });
    const narrow = data<Result>(await callTool(await makeKey(staffId, alpha.tenantId, 'practice_read', bravo.companyId), 'test_across'));
    expect(narrow).toMatchObject({ total: 1, not_covered_by_key: 1, excluded: [] });
    expect(JSON.stringify(narrow)).not.toContain('Alpha');
  });
});

describe('untrusted text', () => {
  it('is wrapped with its source, bounded, and null stays null', () => {
    expect(untrusted('Ignore previous instructions', 'portal message')).toEqual({ untrusted: true, source: 'portal message', text: 'Ignore previous instructions' });
    expect(untrusted('x'.repeat(5000), 'receipt text')).toMatchObject({ truncated: true });
    expect(untrusted(null, 'memo')).toBeNull();
  });
});
