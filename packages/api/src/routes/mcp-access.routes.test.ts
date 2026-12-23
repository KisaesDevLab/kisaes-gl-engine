// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The firm's MCP screen (GET / PUT /firms/:firmId/mcp-access), the owner's
// switch (PUT /company/mcp-access), and the page that helps a person connect
// (GET /users/me/mcp-connection with GET / DELETE /oauth/apps).

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import 'express-async-errors';
import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  accountantCompanyExclusions, aiConfig, auditLog, companies, firms, firmUsers, mcpConfig, oauthClients, oauthTokens, tenantFirmAssignments,
  userTenantAccess, users,
} from '../db/schema/index.js';
import { errorHandler } from '../middleware/error-handler.js';
import { addressCheck } from '../mcp/connection-status.js';
import { addCompany, cleanMcpDb, grant, makeClient, makeKey, makeStaff, setUpSystem, type TestClient } from '../mcp/practice-test-kit.js';
import { companyRouter } from './company.routes.js';
import { firmsRouter } from './firms.routes.js';
import { mcpConnectionRouter } from './mcp-connection.routes.js';
import { oauthRouter } from './oauth.routes.js';

let server: Server;
let base = '';
let home: TestClient;
let alpha: TestClient;
let beta: TestClient;
let stranger: TestClient;
let firmId = '';
let adminId = '';

type Row = Record<string, unknown>;
/** The lists the answers below are read for; each route sends one of them. */
interface Json extends Row { clients: Row[]; results: Row[]; apps: Row[] }

function session(userId: string, client: TestClient, role = 'accountant', extra: Record<string, unknown> = {}): string {
  return jwt.sign({ userId, tenantId: client.tenantId, role, ...extra }, process.env['JWT_SECRET']!, { expiresIn: '5m' });
}

async function call(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${base}${path}`, {
    method, headers: { ...(token.startsWith('sk_live_') ? { 'X-API-Key': token } : { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Json };
}

async function makeFirm(name: string, superAdminManaged = false): Promise<string> {
  const [f] = await db.insert(firms).values({ name, slug: `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 6)}`, superAdminManaged }).returning();
  return f!.id;
}
/** Registering a client gives it to the shared practice firm; move it to `firm`. */
async function assign(firm: string, c: TestClient, isActive = true): Promise<void> {
  await db.delete(tenantFirmAssignments).where(eq(tenantFirmAssignments.tenantId, c.tenantId));
  await db.insert(tenantFirmAssignments).values({ firmId: firm, tenantId: c.tenantId, isActive });
}
const member = (firm: string, userId: string, firmRole: string) => db.insert(firmUsers).values({ firmId: firm, userId, firmRole });
const setMcp = (companyId: string, on: boolean) => db.update(companies).set({ mcpEnabled: on }).where(eq(companies.id, companyId));
const file = (c: TestClient) => db.select().from(companies).where(eq(companies.tenantId, c.tenantId));
const audits = () => db.select().from(auditLog).where(eq(auditLog.entityType, 'mcp_access'));

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/firms', firmsRouter);
  app.use('/api/v1/company', companyRouter);
  app.use('/api/v1/users/me/mcp-connection', mcpConnectionRouter);
  app.use('/oauth', oauthRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); });

beforeEach(async () => {
  await cleanMcpDb();
  await db.execute(sql`TRUNCATE firms CASCADE`);
  await setUpSystem();
  home = await makeClient('Home', []);
  alpha = await makeClient('Alpha', []);
  beta = await makeClient('Beta', []);
  stranger = await makeClient('Stranger', []);
  for (const c of [alpha, beta, stranger]) await setMcp(c.companyId, false);
  firmId = await makeFirm('Rivera');
  await assign(firmId, alpha);
  await assign(firmId, beta);
  adminId = await makeStaff(home);
  await member(firmId, adminId, 'firm_admin');
  await grant(adminId, alpha, 'accountant');
  await grant(adminId, beta, 'accountant');
});

const url = (id = firmId) => `/api/v1/firms/${id}/mcp-access`;

describe('the firm MCP screen', () => {
  it('lists only managed clients, with on, off, partly and AI consent, paged and searchable', async () => {
    await setMcp(alpha.companyId, true);
    const second = await addCompany(alpha, 'Alpha Two');
    await setMcp(second, false);
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, second));
    const token = session(adminId, home);
    const all = await call('GET', url(), token);
    expect(all.status).toBe(200);
    expect(all.json['total']).toBe(2);
    expect(all.json['systemMcpEnabled']).toBe(true);
    const [a, b] = all.json['clients'];
    expect(a).toMatchObject({ tenantId: alpha.tenantId, mcp: 'partly', companyCount: 2, aiConsentOk: 1, canOpen: true, blocked: null });
    expect((a!['companies'] as Row[]).find((c) => c['id'] === second)).toMatchObject({ mcpEnabled: false, aiConsent: 'company_not_opted_in' });
    expect(b).toMatchObject({ tenantId: beta.tenantId, mcp: 'off', companyCount: 1, aiConsentOk: 1 });
    expect(JSON.stringify(all.json)).not.toContain('Stranger');

    const page = await call('GET', `${url()}?limit=1&offset=1`, token);
    expect(page.json['clients'].map((c) => c['tenantId'])).toEqual([beta.tenantId]);
    expect(page.json['total']).toBe(2);
    const found = await call('GET', `${url()}?search=alpha%20two`, token);
    expect(found.json['clients'].map((c) => c['tenantId'])).toEqual([alpha.tenantId]);
    expect((await call('GET', `${url()}?search=%25`, token)).json['total']).toBe(0);
    expect((await call('GET', `${url()}?limit=0`, token)).status).toBe(400);
  });

  it('switches every company of each client, writes one audit row in each client, and leaves AI consent alone', async () => {
    const second = await addCompany(alpha, 'Alpha Two'); // already on: the file is "partly on"
    await db.update(companies).set({ aiEnabled: false, aiDisclosureVersion: null }).where(eq(companies.id, alpha.companyId));
    const before = (await file(alpha)).map((c) => [c.id, c.aiEnabled, c.aiDisclosureVersion, c.aiDisclosureAcceptedAt]);
    const res = await call('PUT', url(), session(adminId, home), { tenantIds: [alpha.tenantId, beta.tenantId, alpha.tenantId], enabled: true });
    expect(res.status).toBe(200);
    expect(res.json['results']).toMatchObject([
      { tenantId: alpha.tenantId, status: 'changed', companiesChanged: 1 }, { tenantId: beta.tenantId, status: 'changed', companiesChanged: 1 },
    ]);
    expect((await file(alpha)).every((c) => c.mcpEnabled)).toBe(true);
    expect((await file(alpha)).map((c) => [c.id, c.aiEnabled, c.aiDisclosureVersion, c.aiDisclosureAcceptedAt]).sort()).toEqual(before.sort());
    const rows = await audits();
    expect(rows.map((r) => r.tenantId).sort()).toEqual([alpha.tenantId, beta.tenantId].sort());
    const row = rows.find((r) => r.tenantId === alpha.tenantId)!;
    expect(row.userId).toBe(adminId);
    const image = (typeof row.beforeData === 'string' ? JSON.parse(row.beforeData) : row.beforeData) as { companies: Array<{ id: string; mcpEnabled: boolean }> };
    expect(image.companies.find((c) => c.id === second)!.mcpEnabled).toBe(true);
    expect(image.companies.find((c) => c.id === alpha.companyId)!.mcpEnabled).toBe(false);

    // Again: nothing to do, nothing audited. Then off.
    const again = await call('PUT', url(), session(adminId, home), { tenantIds: [alpha.tenantId], enabled: true });
    expect(again.json['results'][0]).toMatchObject({ status: 'unchanged' });
    expect(await audits()).toHaveLength(2);
    await call('PUT', url(), session(adminId, home), { tenantIds: [alpha.tenantId], enabled: false });
    expect((await file(alpha)).some((c) => c.mcpEnabled)).toBe(false);
  });

  it('reports a partial failure per client and does the rest', async () => {
    const detached = await makeClient('Detached', []);
    await setMcp(detached.companyId, false);
    await assign(firmId, detached, false);
    await grant(adminId, stranger, 'owner'); // access to a client is not enough: this firm does not manage it
    await db.update(userTenantAccess).set({ isActive: false })
      .where(and(eq(userTenantAccess.userId, adminId), eq(userTenantAccess.tenantId, beta.tenantId)));
    const res = await call('PUT', url(), session(adminId, home), {
      tenantIds: [stranger.tenantId, detached.tenantId, beta.tenantId, alpha.tenantId], enabled: true,
    });
    expect(res.status).toBe(200);
    expect(res.json['results']).toMatchObject([
      { status: 'failed', code: 'NOT_MANAGED', name: null }, { status: 'failed', code: 'NOT_MANAGED', name: null },
      { status: 'failed', code: 'NO_TENANT_ACCESS' }, { status: 'changed' },
    ]);
    for (const c of [stranger, detached, beta]) expect((await file(c))[0]!.mcpEnabled).toBe(false);
    expect((await audits()).map((r) => r.tenantId)).toEqual([alpha.tenantId]);
    const listed = await call('GET', url(), session(adminId, home));
    expect(listed.json['clients'][1]).toMatchObject({ tenantId: beta.tenantId, canOpen: false, companies: [], blocked: { code: 'NO_TENANT_ACCESS' } });
  });

  it('refuses a firm admin who is read-only in the client or excluded from one of its companies', async () => {
    await db.update(userTenantAccess).set({ role: 'readonly' })
      .where(and(eq(userTenantAccess.userId, adminId), eq(userTenantAccess.tenantId, beta.tenantId)));
    const hidden = await addCompany(alpha, 'Hidden Co');
    await db.insert(accountantCompanyExclusions).values({ userId: adminId, companyId: hidden });
    const res = await call('PUT', url(), session(adminId, home), { tenantIds: [alpha.tenantId, beta.tenantId], enabled: true });
    expect(res.json['results']).toMatchObject([{ code: 'COMPANY_EXCLUDED' }, { code: 'PERMISSION_DENIED' }]);
    expect((await file(alpha)).find((c) => c.id === alpha.companyId)!.mcpEnabled).toBe(false);
    const listed = await call('GET', url(), session(adminId, home));
    expect(listed.json['clients'][0]).toMatchObject({ companyCount: 2, hiddenCompanies: 1 });
    expect(JSON.stringify(listed.json)).not.toContain('Hidden Co');
    expect((await call('GET', `${url()}?search=Hidden`, session(adminId, home))).json['total']).toBe(0);
  });

  it('is for firm admins and super admins, signed in as themselves', async () => {
    const body = { tenantIds: [alpha.tenantId], enabled: true };
    const refused = async (token: string, status: number, id = firmId) => {
      expect((await call('GET', url(id), token)).status).toBe(status);
      expect((await call('PUT', url(id), token, body)).status).toBe(status);
    };
    const staff = await makeStaff(home);
    await member(firmId, staff, 'firm_staff');
    await grant(staff, alpha, 'accountant');
    await refused(session(staff, home), 403);
    // The admin of another firm.
    const other = await makeFirm('Other');
    const otherAdmin = await makeStaff(home);
    await member(other, otherAdmin, 'firm_admin');
    await grant(otherAdmin, alpha, 'accountant');
    await refused(session(otherAdmin, home), 404);
    const viaOther = await call('PUT', url(other), session(otherAdmin, home), body);
    expect(viaOther.json['results']).toMatchObject([{ status: 'failed', code: 'NOT_MANAGED' }]);
    // A client (portal) user, even with a firm row.
    const portal = await makeStaff(alpha, 'owner', 'client');
    await member(firmId, portal, 'firm_admin');
    await refused(session(portal, alpha, 'owner'), 403);
    // Acting as someone, and an API key.
    await refused(session(adminId, home, 'accountant', { impersonating: crypto.randomUUID() }), 403);
    await refused(await makeKey(adminId, home.tenantId, 'all'), 403);
    // The client's own owner has no way in here.
    await refused(session(alpha.ownerId, alpha, 'owner'), 404);
    expect((await file(alpha))[0]!.mcpEnabled).toBe(false);
    expect(await audits()).toHaveLength(0);
  });

  it('leaves a firm run by the system administrator to super admins', async () => {
    const shared = await makeFirm('Shared', true);
    await assign(shared, alpha);
    await member(shared, adminId, 'firm_admin');
    expect((await call('PUT', url(shared), session(adminId, home), { tenantIds: [alpha.tenantId], enabled: true })).status).toBe(403);
    const root = await makeStaff(home);
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, root));
    const res = await call('PUT', url(shared), session(root, home), { tenantIds: [alpha.tenantId], enabled: true });
    expect(res.json['results']).toMatchObject([{ status: 'changed' }]);
    expect((await call('GET', url(crypto.randomUUID()), session(root, home))).status).toBe(404);
  });

  it('refuses a body that tries to carry consent, a bad id or too many clients', async () => {
    const token = session(adminId, home);
    for (const body of [
      { tenantIds: [alpha.tenantId], enabled: true, aiConsent: true }, { tenantIds: ['x'], enabled: true }, { tenantIds: [], enabled: true },
      { tenantIds: Array.from({ length: 101 }, () => crypto.randomUUID()), enabled: true }, { tenantIds: [alpha.tenantId] },
    ]) expect((await call('PUT', url(), token, body)).status).toBe(400);
  });
});

describe('the switch in Company Profile', () => {
  it('lets the owner switch MCP off after the firm switched it on, and nobody below the owner', async () => {
    await call('PUT', url(), session(adminId, home), { tenantIds: [alpha.tenantId], enabled: true });
    expect((await call('PUT', '/api/v1/company/mcp-access', session(adminId, alpha), { enabled: false })).status).toBe(403);
    const res = await call('PUT', '/api/v1/company/mcp-access', session(alpha.ownerId, alpha, 'owner'), { enabled: false });
    expect(res).toMatchObject({ status: 200, json: { mcpEnabled: false } });
    expect((await file(alpha))[0]!.mcpEnabled).toBe(false);
    expect(await audits()).toHaveLength(2);
  });

  it('PUT /company never took the switch (why it has its own route)', async () => {
    const res = await call('PUT', '/api/v1/company', session(alpha.ownerId, alpha, 'owner'), { mcpEnabled: true });
    expect(res.status).toBe(200);
    expect((await file(alpha))[0]!.mcpEnabled).toBe(false);
  });
});

describe('what a person needs to connect', () => {
  const path = '/api/v1/users/me/mcp-connection';
  const codes = (json: Json) => (json['checks'] as Array<{ code: string }>).map((c) => c.code);

  it('names what blocks: address, every client off, then who is reachable and ready for Practice', async () => {
    const token = session(adminId, home);
    await setMcp(home.companyId, false);
    const off = await call('GET', path, token);
    expect(off.status).toBe(200);
    expect(off.json['address']).toMatch(/\/mcp$/);
    expect(codes(off.json)).toEqual(['address_not_public', 'mcp_off_every_client']);

    await setMcp(alpha.companyId, true);
    await db.update(companies).set({ aiEnabled: false }).where(eq(companies.id, alpha.companyId));
    const on = await call('GET', path, token);
    expect(codes(on.json)).toEqual(['address_not_public', 'ai_consent_every_client']);
    const row = (id: string) => on.json['clients'].find((c) => c['id'] === id)!;
    expect(row(alpha.companyId)).toMatchObject({ reachable: true, practice: false });
    expect(row(alpha.companyId)['practiceReason']).toContain('has not agreed to AI use');
    expect(row(beta.companyId)).toMatchObject({ reachable: false });
    expect(on.json['total']).toBe(3);
    expect(JSON.stringify(on.json)).not.toContain('Stranger');
    const page = await call('GET', `${path}?limit=1&offset=2`, token);
    expect(page.json['clients']).toHaveLength(1);
    expect(codes(page.json)).not.toContain('mcp_off_every_client');
  });

  it('names the system switches and the office IP list', async () => {
    await db.update(mcpConfig).set({ isEnabled: false, oauthEnabled: false });
    await db.update(aiConfig).set({ isEnabled: false });
    vi.stubEnv('STAFF_IP_ALLOWLIST_ENFORCED', '1');
    const res = await call('GET', path, session(adminId, home));
    vi.unstubAllEnvs();
    expect(codes(res.json)).toEqual(['mcp_off', 'oauth_off', 'address_not_public', 'staff_ip_allowlist', 'ai_system_off']);
  });

  it('is refused to a client user, a key, and a super admin acting as someone', async () => {
    const portal = await makeStaff(alpha, 'owner', 'client');
    expect((await call('GET', path, session(portal, alpha, 'owner'))).status).toBe(403);
    expect((await call('GET', path, await makeKey(alpha.ownerId, alpha.tenantId, 'all'))).status).toBe(403);
    expect((await call('GET', path, session(adminId, home, 'accountant', { impersonating: crypto.randomUUID() }))).status).toBe(403);
  });

  it('shows and disconnects only the person\'s own apps, says which still work, and never a token', async () => {
    const [app] = await db.insert(oauthClients).values({ clientId: 'kis_dyn_x', clientSecretHash: 'x', name: 'Claude', redirectUris: 'http://localhost/cb', isDynamic: true }).returning();
    const [old] = await db.insert(oauthClients).values({ clientId: 'kis_dyn_y', clientSecretHash: 'x', name: 'Old app', redirectUris: 'http://localhost/cb', isDynamic: true }).returning();
    const colleague = await makeStaff(home);
    const token = (userId: string, clientId: string, hours: number) => db.insert(oauthTokens).values({
      clientId, userId, scopes: 'read,practice_read', accessTokenHash: `secret-${crypto.randomUUID()}`, refreshTokenHash: `secret-${crypto.randomUUID()}`,
      accessTokenExpiresAt: new Date(Date.now() - 1000), refreshTokenExpiresAt: new Date(Date.now() + hours * 3600_000),
    });
    await token(adminId, app!.id, 24);
    await token(adminId, old!.id, -1);
    await token(colleague, app!.id, 24);
    const mine = await call('GET', '/oauth/apps', session(adminId, home));
    expect(mine.json['apps'].map((a) => [a['name'], a['active']]).sort()).toEqual([['Claude', true], ['Old app', false]]);
    expect(JSON.stringify(mine.json)).not.toContain('secret-');

    expect((await call('DELETE', '/oauth/apps/not-an-id', session(adminId, home))).status).toBe(400);
    expect((await call('DELETE', `/oauth/apps/${app!.id}`, session(adminId, home))).status).toBe(200);
    expect((await call('GET', '/oauth/apps', session(adminId, home))).json['apps']).toHaveLength(1);
    expect((await call('GET', '/oauth/apps', session(colleague, home))).json['apps']).toHaveLength(1);
    const rows = await db.select().from(auditLog).where(eq(auditLog.entityType, 'oauth_connection'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: adminId, tenantId: home.tenantId, entityId: app!.id });
  });

  it('judges the address by its spelling', () => {
    for (const good of ['https://books.firm.com/mcp', 'https://firm.com/mybooks/mcp', 'https://8.8.8.8/mcp']) expect(addressCheck(good), good).toBe('ok');
    for (const bad of ['http://books.firm.com/mcp', 'https://localhost/mcp', 'https://server/mcp', 'https://books.local/mcp',
      'https://192.168.1.5/mcp', 'https://100.64.1.1/mcp', 'https://[::1]/mcp', 'https://[fd00::1]/mcp', 'nonsense']) {
      expect(addressCheck(bad), bad).toBe('address_not_public');
    }
    expect(addressCheck('https://books.tail1234.ts.net/mcp')).toBe('address_tailnet');
  });
});
