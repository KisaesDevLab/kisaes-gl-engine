// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// create_client. The dispatcher checks nothing about the person for a tool
// that runs in no client, so who may use it is tested here in full. "Writes
// nothing" and "leaves nothing" are checked on every table of the database.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';

vi.mock('./rate-limiter.js', () => ({ checkRateLimit: () => ({ allowed: true }) }));
const { broken, desktop, failing } = vi.hoisted(() => {
  const step = { step: '' };
  return {
    broken: step,
    desktop: { on: false },
    /** The step named in `broken` does its work and then fails. */
    failing: <A extends unknown[], R>(name: string, real: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
      const result = await real(...a);
      if (step.step === name) throw new Error('secret database detail');
      return result;
    },
  };
});
vi.mock('../services/tenant-firm-assignment.service.js', async (original) => {
  const real = await original<typeof import('../services/tenant-firm-assignment.service.js')>();
  return { ...real, assignTenant: failing('firm', real.assignTenant) };
});
vi.mock('../services/feature-flags.service.js', async (original) => {
  const real = await original<typeof import('../services/feature-flags.service.js')>();
  return { ...real, seedDefaultsForNewTenant: failing('flags', real.seedDefaultsForNewTenant) };
});
vi.mock('../services/accounts.service.js', async (original) => {
  const real = await original<typeof import('../services/accounts.service.js')>();
  return { ...real, seedFromTemplate: failing('chart', real.seedFromTemplate) };
});
vi.mock('../middleware/audit.js', async (original) => {
  const real = await original<typeof import('../middleware/audit.js')>();
  const auditLog: typeof real.auditLog = async (...a) => {
    await real.auditLog(...a);
    if (broken.step === 'audit' && a[2] === 'tenant') throw new Error('secret database detail');
  };
  return { ...real, auditLog };
});
vi.mock('../desktop/profile.js', async (original) => {
  const real = await original<typeof import('../desktop/profile.js')>();
  return { ...real, isDesktop: () => desktop.on || real.isDesktop() };
});

import { db, pool } from '../db/index.js';
import {
  accounts, auditLog, companies, firmUsers, firms, mcpDailyCounts, tenantFirmAssignments, tenants, userTenantAccess, users,
} from '../db/schema/index.js';
import { assignTenant } from '../services/tenant-firm-assignment.service.js';
import { NEW_CLIENTS, getTool } from './registry.js';
import {
  callTool, cleanMcpDb, data, failure, grant, makeClient, makeKey, makeOAuthToken, makeStaff, setUpSystem, type TestClient,
} from './practice-test-kit.js';

interface Preview {
  confirm_token: string;
  preview: { name: string; entity_type: string; business_type: string; firm: { id: string | null; name: string }; similar_clients: { total: number; names: string[] } };
}
interface Made { created: boolean; company_id: string; firm: { id: string }; next_steps: string[] }

let alpha: TestClient;
let other: TestClient;
let firmA = '';
let firmB = '';
let staff = '';
let token = '';

const NEW = { name: 'Harbor Bakery LLC', entity_type: 's_corp' };
const call = (args: Record<string, unknown> = NEW, as = token) => callTool(as, 'create_client', args);
const code = async (args?: Record<string, unknown>, as?: string) => failure(await call(args, as))?.split(':')[0];

async function makeFirm(name: string): Promise<string> {
  const [f] = await db.insert(firms).values({ name, slug: name.toLowerCase().replace(/ /g, '-') }).returning();
  return f!.id;
}
const join = (userId: string, firmId: string, firmRole = 'firm_staff', isActive = true) => db.insert(firmUsers).values({ firmId, userId, firmRole, isActive });

/** A person homed at Alpha with this role there, and a connected app signed in as them. */
async function person(role: string, opts: { firm?: string; userType?: 'staff' | 'client' } = {}): Promise<{ id: string; token: string }> {
  const id = await makeStaff(alpha, role, opts.userType);
  await grant(id, alpha, role);
  if (opts.firm) await join(id, opts.firm);
  return { id, token: await makeOAuthToken(id, 'practice') };
}

/** Rows per table, without the tables the MCP dispatcher itself writes. */
async function rowCounts(): Promise<Record<string, number>> {
  const { rows } = await db.execute<{ t: string }>(sql`
    SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      AND table_name NOT IN ('mcp_confirmations', 'mcp_request_log', 'mcp_daily_counts')`);
  const counted = await db.execute<{ t: string; n: number }>(sql.raw(
    rows.map((r) => `SELECT '${r.t}' AS t, count(*)::int AS n FROM "${r.t}"`).join(' UNION ALL ')));
  return Object.fromEntries(counted.rows.map((r) => [r.t, r.n]));
}

beforeAll(async () => {
  await cleanMcpDb();
  await db.execute(sql`TRUNCATE firms CASCADE`);
  await setUpSystem();
  alpha = await makeClient('Alpha', []);
  other = await makeClient('Harbor', []);
  firmA = await makeFirm('Firm A');
  firmB = await makeFirm('Firm B');
  await assignTenant(firmA, { tenantId: alpha.tenantId, force: true }, alpha.ownerId);
  await assignTenant(firmB, { tenantId: other.tenantId, force: true }, other.ownerId);
  ({ id: staff, token } = await person('accountant', { firm: firmA }));
}, 60_000);

beforeEach(async () => {
  broken.step = '';
  desktop.on = false;
  await db.delete(mcpDailyCounts);
});

afterAll(async () => {
  await cleanMcpDb();
  await db.execute(sql`TRUNCATE firms CASCADE`);
  await pool.end();
});

describe('create_client', () => {
  it('previews without writing anything, then creates the client with MCP and AI off', async () => {
    const before = await rowCounts();
    const p = data<Preview>(await call());
    expect(p.preview).toMatchObject({
      name: 'Harbor Bakery LLC', entity_type: 'S corporation', business_type: 'General Business', firm: { id: firmA, name: 'Firm A' },
    });
    expect(await rowCounts()).toEqual(before);

    const made = data<Made>(await call({ ...NEW, confirm_token: p.confirm_token }));
    expect(made).toMatchObject({ created: true, firm: { id: firmA }, mcp_access: 'off', ai_consent: 'off' });
    expect(made.next_steps[0]).toContain('An admin of Firm A or a super admin');
    const company = (await db.query.companies.findFirst({ where: eq(companies.id, made.company_id) }))!;
    expect(company).toMatchObject({ businessName: 'Harbor Bakery LLC', entityType: 's_corp', mcpEnabled: false, aiEnabled: false, chatSupportEnabled: false });
    expect(company.aiDisclosureAcceptedAt).toBeNull();
    const tenantId = company.tenantId;
    expect((await db.select().from(accounts).where(eq(accounts.tenantId, tenantId))).length).toBeGreaterThan(10);
    expect(await db.select().from(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, tenantId))).toMatchObject([{ firmId: firmA, isActive: true }]);
    expect(await db.select().from(userTenantAccess).where(eq(userTenantAccess.tenantId, tenantId))).toMatchObject([{ userId: staff, role: 'accountant' }]);

    const rows = await db.select().from(auditLog).where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.entityType, 'tenant')));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'create', userId: staff });
    expect(JSON.stringify(rows[0]!.afterData)).toMatch(/via.*mcp/);

    // The new client is not open to MCP, and the code works once.
    expect(failure(await callTool(token, 'get_close_status', { company_id: made.company_id, period_start: '2026-05-01', period_end: '2026-06-01' }))).toMatch(/^MCP_DISABLED/);
    expect(await code({ ...NEW, confirm_token: p.confirm_token })).toBe('CONFIRM_USED');
  }, 60_000);

  it('names similar clients the person can open, and never one they cannot', async () => {
    const p = data<Preview>(await call({ ...NEW, name: 'Harbor' }));
    expect(p.preview.similar_clients.names).toContain('Harbor Bakery LLC');
    expect(JSON.stringify(p)).not.toContain('Harbor Co');
    expect(data<Preview>(await call({ ...NEW, name: 'Zenith Optics' })).preview.similar_clients).toMatchObject({ total: 0, names: [] });
  });

  it('refuses what the app would quietly replace', async () => {
    expect(failure(await call({ ...NEW, business_type: 'space_mining' }))).toMatch(/^BUSINESS_TYPE_UNKNOWN[\s\S]*general_business/);
    expect(await code({ ...NEW, entity_type: 'trust' })).toBe('INVALID_PARAMS');
    expect(await code({ ...NEW, name: '   ' })).toBe('INVALID_PARAMS');
  });

  it('is limited to 10 a day per person', () => {
    expect(getTool('create_client')).toMatchObject({ signedInOnly: true, scope: 'practice', twoStep: { cap: NEW_CLIENTS } });
    expect(NEW_CLIENTS).toMatchObject({ limit: 10, perCompany: false });
  });
});

describe('create_client: who may', () => {
  it('needs a personal sign-in with the practice scope, outside desktop mode', async () => {
    expect(await code(NEW, await makeKey(staff, alpha.tenantId, 'all'))).toBe('SIGN_IN_REQUIRED');
    expect(await code(NEW, await makeOAuthToken(staff, 'practice_read'))).toBe('SCOPE_DENIED');
    desktop.on = true;
    expect(await code()).toBe('NOT_IN_DESKTOP');
  });

  it('refuses everybody without the firm membership and the role in one of its clients', async () => {
    expect(await code(NEW, (await person('accountant')).token)).toBe('FIRM_MEMBERSHIP_REQUIRED');
    for (const role of ['owner', 'readonly']) expect(await code(NEW, (await person(role, { firm: firmA })).token), role).toBe('ROLE_REQUIRED');
    expect(await code(NEW, (await person('bookkeeper', { firm: firmA })).token)).toBeUndefined();

    // A read-only member of the firm, although accountant in its client.
    const looker = await person('accountant');
    await join(looker.id, firmA, 'firm_readonly');
    expect(await code(NEW, looker.token)).toBe('FIRM_ROLE_REQUIRED');

    // Accountant only in a client another firm manages.
    const elsewhere = await person('accountant', { firm: firmB });
    expect(await code(NEW, elsewhere.token)).toBe('ROLE_REQUIRED');

    // Access to the only client switched off; membership switched off; the firm no longer manages it.
    const off = await person('accountant', { firm: firmA });
    await db.update(userTenantAccess).set({ isActive: false }).where(eq(userTenantAccess.userId, off.id));
    expect(await code(NEW, off.token)).toBe('ROLE_REQUIRED');
    const left = await person('accountant');
    await join(left.id, firmA, 'firm_admin', false);
    expect(await code(NEW, left.token)).toBe('FIRM_MEMBERSHIP_REQUIRED');
    const fresh = await person('accountant', { firm: firmA });
    await db.update(tenantFirmAssignments).set({ isActive: false }).where(and(eq(tenantFirmAssignments.tenantId, alpha.tenantId), eq(tenantFirmAssignments.firmId, firmA)));
    expect(await code(NEW, fresh.token)).toBe('ROLE_REQUIRED');
    await assignTenant(firmA, { tenantId: alpha.tenantId, force: true }, alpha.ownerId);
    expect(await code(NEW, fresh.token)).toBeUndefined();
  });

  it('never lets a client-type user in, not even one marked super admin', async () => {
    const portal = await person('accountant', { firm: firmA, userType: 'client' });
    expect(await code(NEW, portal.token)).toBe('PRACTICE_STAFF_ONLY');
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, portal.id));
    expect(await code(NEW, portal.token)).toBe('PRACTICE_STAFF_ONLY');
  });

  it('checks again at the confirmation', async () => {
    const p = await person('accountant', { firm: firmA });
    const seen = data<Preview>(await call(NEW, p.token));
    await db.update(firmUsers).set({ isActive: false }).where(eq(firmUsers.userId, p.id));
    expect(await code({ ...NEW, confirm_token: seen.confirm_token }, p.token)).toBe('FIRM_MEMBERSHIP_REQUIRED');
  });

  it('is refused when a similar client appears after the preview', async () => {
    const p = await person('accountant', { firm: firmA });
    const args = { ...NEW, name: 'Quartz Dental' };
    const seen = data<Preview>(await call(args, p.token));
    const twin = await makeClient('Quartz', []);
    await db.update(companies).set({ businessName: 'Quartz Dental Inc' }).where(eq(companies.id, twin.companyId));
    await grant(p.id, twin, 'accountant');
    expect(await code({ ...args, confirm_token: seen.confirm_token }, p.token)).toBe('CHANGED_SINCE_PREVIEW');
    expect(await db.select().from(tenants).where(eq(tenants.name, 'Quartz Dental'))).toEqual([]);
  });

  it('asks which firm, listing only the person\'s own, and refuses any other', async () => {
    const firmC = await makeFirm('Firm C');
    const both = await person('accountant', { firm: firmA });
    await join(both.id, firmC, 'firm_admin');
    const refused = failure(await call(NEW, both.token))!;
    expect(refused).toMatch(/^FIRM_SELECTION_REQUIRED/);
    expect(refused).toContain(firmA);
    expect(refused).toContain(firmC);
    expect(refused).not.toContain('Firm B');
    expect(data<Preview>(await call({ ...NEW, firm_id: firmA }, both.token)).preview.firm.name).toBe('Firm A');
    // An admin of Firm C, but with the role in none of its clients.
    expect(await code({ ...NEW, firm_id: firmC }, both.token)).toBe('ROLE_REQUIRED');
    const foreign = failure(await call({ ...NEW, firm_id: firmB }, both.token));
    expect(foreign).toMatch(/^NOT_FOUND/);
    expect(foreign).not.toContain('Firm B');
  });
});

describe('create_client: failing half way', () => {
  it.each(['chart', 'flags', 'firm', 'audit'])('leaves nothing of the client when it breaks after the %s', async (step) => {
    const name = `Broken ${step}`;
    const p = data<Preview>(await call({ ...NEW, name }));
    const before = await rowCounts();
    broken.step = step;
    const said = failure(await call({ ...NEW, name, confirm_token: p.confirm_token }))!;
    broken.step = '';
    expect(said).toMatch(/^CLIENT_NOT_CREATED: .*Nothing was left behind/);
    expect(said).not.toContain('secret');
    expect(await rowCounts()).toEqual(before);
    expect(await db.select().from(tenants).where(eq(tenants.name, name))).toEqual([]);
  }, 60_000);
});

// Last: it takes the firms away.
describe('create_client: a super admin without a firm', () => {
  it('previews the system firm without making it, then creates it with the client', async () => {
    await db.execute(sql`TRUNCATE firms CASCADE`);
    const root = await person('owner');
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, root.id));
    const before = await rowCounts();
    const p = data<Preview>(await call(NEW, root.token));
    expect(p.preview.firm.id).toBeNull();
    expect(await rowCounts()).toEqual(before);
    const made = data<Made>(await call({ ...NEW, confirm_token: p.confirm_token }, root.token));
    expect(await db.select().from(firms)).toMatchObject([{ id: made.firm.id, name: p.preview.firm.name }]);
    expect(await db.query.companies.findFirst({ where: eq(companies.id, made.company_id) })).toMatchObject({ mcpEnabled: false, aiEnabled: false });
  }, 60_000);
});
