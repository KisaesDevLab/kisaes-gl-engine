// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The people a company's rows name but its backup does not list as users,
// through the REAL app.ts on two installs with their own databases and user
// ids: they are names-only people of the restored company, never users and
// never somebody of the install it is restored on. The backup carries their
// names; one that does not is restored all the same.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import { startLanEngine, OWNER, type LanEngine } from '../../desktop/lan.test-support.js';
import { ArchiveReader } from './archive-reader.js';
import { rewriteParts } from './archive-rewrite.test-support.js';
import { IDENTITY_ENTRIES, tablePartName } from './format.js';

type Json = Record<string, any>;
interface Person { id: string; email: string; password: string }

const passphrase = 'a passphrase for this test';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-people-'));
const at = (name: string) => path.join(work, `${name}.zip`);
const NAMES = tablePartName('transfer_user_names');
const UNLISTED = 'Person not named in the backup';

let e: LanEngine;
let jwt = '';

const call = async (method: string, p: string, body?: unknown, token = jwt, company?: string): Promise<Json> => {
  const r = await e.call('host', p, { method, body, jwt: token, company });
  expect(r.status, `${method} ${p}: ${JSON.stringify(r.json)}`).toBeLessThan(300);
  return r.json as Json;
};
const into = async (token: string, tenantId: string): Promise<string> =>
  (await call('POST', '/api/v1/auth/switch-tenant', { tenantId }, token))['tokens'].accessToken as string;
const signIn = async (p: { email: string; password: string }): Promise<string> => (await e.login('host', p)).accessToken;
const job = async (p: string, body: unknown, token = jwt): Promise<Json> => {
  const { jobId } = await call('POST', p, body, token);
  for (;;) {
    const j = await call('GET', `/api/v1/tenant-archives/jobs/${jobId}`, undefined, token);
    if (j['status'] === 'succeeded' || j['status'] === 'failed') return j;
    await new Promise((done) => setTimeout(done, 50));
  }
};
const backup = async (tenantId: string, name: string, token = jwt): Promise<string> => {
  const j = await job(`/api/v1/tenants/${tenantId}/archives`, { passphrase }, token);
  expect([j['error'], j['result']?.warnings]).toEqual([undefined, []]);
  fs.copyFileSync(j['result'].path, at(name));
  return at(name);
};
/** A test restore, which must say the same, then the restore. */
const restore = async (file: string): Promise<Json> => {
  const tested = await job('/api/v1/tenant-archives/test-restore', { passphrase, path: file });
  await call('POST', '/api/v1/desktop/maintenance', {});
  const j = await job('/api/v1/tenant-archives/import', { passphrase, path: file });
  await call('DELETE', '/api/v1/desktop/maintenance');
  expect(tested['result']?.testRestore?.passed, JSON.stringify([tested, j])).toBe(j['status'] === 'succeeded');
  return j;
};
const restored = async (file: string): Promise<string> => {
  const j = await restore(file);
  expect(j['error']).toBeUndefined();
  return j['result'].tenantId as string;
};
const refused = async (file: string): Promise<string[]> => {
  const j = await restore(file);
  expect(j['error']?.code, JSON.stringify(j)).toBe('ARCHIVE_VERIFY_FAILED');
  return j['error'].details.tables as string[];
};
async function mainAdmin(name: string): Promise<Person> {
  const [w] = await e.query<{ id: string }>('SELECT id FROM tenants WHERE is_workspace');
  const p = { email: `${name.toLowerCase()}@example.test`, password: `${name}-password-123` };
  const [u] = await e.query<{ id: string }>(
    `INSERT INTO users (tenant_id, email, password_hash, display_name, role, is_super_admin) VALUES ($1, $2, $3, $4, 'owner', true) RETURNING id`,
    [w!.id, p.email, await bcrypt.hash(p.password, 4), name]);
  await e.query(`INSERT INTO user_tenant_access (user_id, tenant_id, role) VALUES ($1, $2, 'readonly')`, [u!.id, w!.id]);
  return { id: u!.id, ...p };
}
const ownerId = async () => (await e.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [OWNER.email]))[0]!.id;
/** Who did what in a company, as its audit trail shows it. */
const trail = async (tenantId: string): Promise<string[]> => {
  const rows = (await call('GET', '/api/v1/audit-log?limit=500', undefined, await into(jwt, tenantId)))['data'] as Json[];
  return rows.map((r) => `${r['entity_type']} ${r['action']}: ${r['userName'] ?? (r['user_id'] ? 'UNKNOWN' : '-')}`);
};
/** Everything about the users of the install and the other companies' people and rights. */
const everybody = async (except: string[] = []) => JSON.stringify([
  await e.query('SELECT to_jsonb(u) AS u FROM users u ORDER BY id'),
  await e.query('SELECT user_id, tenant_id, role, is_active FROM user_tenant_access WHERE tenant_id <> ALL($1::uuid[]) ORDER BY 1, 2', [except]),
  await e.query('SELECT tenant_id, user_id, display_name FROM transfer_user_names WHERE tenant_id <> ALL($1::uuid[]) ORDER BY 1, 2', [except]),
]);
const start = async () => {
  e = await startLanEngine({ env: { MAX_SESSIONS_PER_USER: '20' } });
  jwt = await signIn(OWNER);
};

/** What install 1 left: Second's company, in which its first main Admin (OWNER, not a member) worked. */
let made: { tenantId: string; company: string; ownerId: string; secondId: string };

beforeAll(async () => {
  await start();
  try {
    await e.query("UPDATE users SET display_name = 'First Admin' WHERE email = $1", [OWNER.email]);
    const second = await mainAdmin('Second');
    const theirs = await signIn(second);
    const tenantId = (await call('POST', '/api/v1/tenants', { name: 'Theirs' }, theirs))['id'] as string;
    const company = (await e.query<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1', [tenantId]))[0]!.id;
    const inIt = await into(jwt, tenantId);
    made = { tenantId, company, ownerId: await ownerId(), secondId: second.id };
    await call('POST', '/api/v1/accounts', { name: 'Tools', accountType: 'expense', accountNumber: '9701' }, inIt);
    await call('POST', '/api/v1/budgets', { name: 'Plan', fiscalYear: 2026 }, inIt, company);
    await e.query('UPDATE companies SET ai_disclosure_accepted_by = $2, ai_disclosure_accepted_at = now() WHERE id = $1', [company, made.ownerId]);
    await e.query('INSERT INTO portal_settings_per_company (company_id, bill_pay_notify_user_id) VALUES ($1, $2)', [company, made.ownerId]);
    await e.query(`INSERT INTO audit_log (tenant_id, user_id, action, entity_type, entity_id, after_data) VALUES ($1, $2, 'update', 'user_super_admin', $3, '{"isSuperAdmin": false}')`,
      [tenantId, made.ownerId, second.id]);
    await call('POST', '/api/v1/accounts', { name: 'Paint', accountType: 'expense', accountNumber: '9702' }, await into(theirs, tenantId));
    await backup(tenantId, 'first');
    await backup(tenantId, 'named', theirs);
    await e.query('UPDATE companies SET ai_disclosure_accepted_by = $2 WHERE id = $1', [company, second.id]);
    await e.query('UPDATE portal_settings_per_company SET bill_pay_notify_user_id = $2 WHERE company_id = $1', [company, second.id]);
    await backup(tenantId, 'of-a-user', theirs);

    // Another company of Second's, with two members whose access is switched off.
    const off = (await call('POST', '/api/v1/tenants', { name: 'Switched off' }, theirs))['id'] as string;
    const third = await mainAdmin('Third');
    await e.query("INSERT INTO user_tenant_access (user_id, tenant_id, role, is_active) VALUES ($1, $3, 'readonly', false), ($2, $3, 'bookkeeper', false)",
      [made.ownerId, third.id, off]);
    await backup(off, 'switched-off', theirs);
  } finally {
    await e.close();
  }
  await start();
}, 300_000);
afterAll(async () => {
  await e?.close();
  fs.rmSync(work, { recursive: true, force: true });
});

const linesOf = async (file: string, part: string): Promise<Json[]> => {
  const out: Json[] = [];
  for await (const l of (await ArchiveReader.open(file, passphrase)).lines(part)) out.push(JSON.parse(l) as Json);
  return out;
};
/** The backup without the names of such people, as engines before made it. */
const unnamed = async (name: string, change: (part: string, lines: string[]) => string[] | undefined = () => undefined): Promise<string> => {
  await rewriteParts(at('named'), at(name), passphrase, (part, lines) => (part === NAMES ? [] : change(part, lines)));
  return at(name);
};
const inBudgets = (id: string) => (part: string, lines: string[]) =>
  (part === tablePartName('budgets') ? lines.map((l) => l.split(made.ownerId).join(id)) : undefined);

describe('a backup of a company somebody worked in without belonging to it', () => {
  it('carries the name of that person, and only of them', async () => {
    expect((await linesOf(at('named'), NAMES)).map((l) => [l['user_id'], l['display_name']])).toEqual([[made.ownerId, 'First Admin']]);
    expect((await linesOf(at('named'), IDENTITY_ENTRIES.users)).map((l) => l['id'])).toEqual([made.secondId]);
  });

  it('restores on another install; the audit trail names who did what', async () => {
    const before = await e.query('SELECT to_jsonb(u) AS u FROM users u ORDER BY id');
    const tenantId = await restored(at('named'));
    const rows = await trail(tenantId);
    for (const row of ['account create: First Admin (ClientLedger)', 'account create: Second', 'user_super_admin update: First Admin (ClientLedger)',
      'tenant_archive create: First Admin (ClientLedger)', `tenant_import create: ${OWNER.displayName}`]) expect(rows).toContain(row);
    expect(rows.filter((r) => r.endsWith('UNKNOWN'))).toEqual([]);

    // The same id behind every record of theirs, and nobody's here.
    const [person] = await e.query<Json>('SELECT user_id, display_name FROM transfer_user_names WHERE tenant_id = $1', [tenantId]);
    expect(await e.query('SELECT created_by FROM budgets WHERE tenant_id = $1', [tenantId])).toEqual([{ created_by: person!['user_id'] }]);
    expect(await e.query('SELECT 1 FROM users WHERE id = $1', [person!['user_id']])).toEqual([]);
    // No user to point at: who accepted the AI disclosure is empty, when stays.
    expect(await e.query('SELECT ai_disclosure_accepted_by AS by, ai_disclosure_accepted_at IS NOT NULL AS at FROM companies WHERE tenant_id = $1', [tenantId]))
      .toEqual([{ by: null, at: true }]);
    const members = await e.query<Json>('SELECT u.email, a.role FROM user_tenant_access a JOIN users u ON u.id = a.user_id WHERE a.tenant_id = $1 ORDER BY 1', [tenantId]);
    expect(members).toEqual([{ email: OWNER.email, role: 'owner' }, { email: 'second@example.test', role: 'owner' }].sort((a, b) => a.email.localeCompare(b.email)));
    // Second came with the company; nobody else changed.
    expect(await e.query("SELECT is_super_admin FROM users WHERE email = 'second@example.test'")).toEqual([{ is_super_admin: false }]);
    expect(await e.query(`SELECT to_jsonb(u) AS u FROM users u WHERE email <> 'second@example.test' ORDER BY id`)).toEqual(before);

    // Its own backup restores again, with the names.
    const again = await restored(await backup(tenantId, 'again'));
    expect((await trail(again)).filter((r) => r.startsWith('account create')).sort()).toEqual(['account create: First Admin (ClientLedger)', 'account create: Second']);
  }, 180_000);

  it('has nobody but its users in the columns that can only hold a user', async () => {
    for (const [file, id] of [['named', null], ['of-a-user', made.secondId]] as const) {
      expect((await linesOf(at(file), tablePartName('companies'))).map((l) => l['ai_disclosure_accepted_by'])).toEqual([id]);
      expect((await linesOf(at(file), tablePartName('portal_settings_per_company'))).map((l) => l['bill_pay_notify_user_id'])).toEqual([id]);
    }
    const tenantId = await restored(at('of-a-user'));
    const [second] = await e.query<Json>("SELECT id FROM users WHERE email = 'second@example.test'");
    expect(await e.query('SELECT c.ai_disclosure_accepted_by AS by, p.bill_pay_notify_user_id AS notify FROM companies c JOIN portal_settings_per_company p ON p.company_id = c.id WHERE c.tenant_id = $1', [tenantId]))
      .toEqual([{ by: second!['id'], notify: second!['id'] }]);
  }, 120_000);

  it('restores with somebody else in one of them: it is empty', async () => {
    const tenantId = await restored(await unnamed('notify', (part, lines) => (part === tablePartName('portal_settings_per_company')
      ? lines.map((l) => l.replace('"bill_pay_notify_user_id":null', `"bill_pay_notify_user_id":"${made.ownerId}"`)) : undefined)));
    expect(await e.query('SELECT p.bill_pay_notify_user_id AS notify FROM companies c JOIN portal_settings_per_company p ON p.company_id = c.id WHERE c.tenant_id = $1', [tenantId]))
      .toEqual([{ notify: null }]);
  }, 120_000);

  it('is one the company can be deleted against', async () => {
    // A company of somebody else's in which OWNER, no member, adds an account.
    const name = 'To be deleted';
    const tenantId = (await call('POST', '/api/v1/tenants', { name }, await signIn(await mainAdmin('Founder'))))['id'] as string;
    await e.query("UPDATE users SET display_name = 'First Admin' WHERE email = $1", [OWNER.email]);
    await call('POST', '/api/v1/accounts', { name: 'Tools', accountType: 'expense', accountNumber: '9701' }, await into(jwt, tenantId));
    const file = await backup(tenantId, 'before-delete');
    expect((await linesOf(file, NAMES)).map((l) => l['display_name'])).toEqual(['First Admin']);
    expect(await e.query('SELECT 1 FROM transfer_user_names WHERE tenant_id = $1', [tenantId])).toEqual([]);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const gone = await call('POST', `/api/v1/tenants/${tenantId}/delete`, { confirmName: name, archive: { path: file, sha256 }, passphrase });
    expect(gone['tenantId']).toBe(tenantId);
    expect(await e.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId])).toEqual([]);
    expect(await trail(await restored(file))).toContain('account create: First Admin (ClientLedger)');
  }, 180_000);

  it('restores without the names too: such people are told apart from everybody else', async () => {
    const tenantId = await restored(await unnamed('unnamed'));
    const rows = await trail(tenantId);
    for (const row of [`account create: ${UNLISTED} (ClientLedger)`, 'account create: Second', `user_super_admin update: ${UNLISTED} (ClientLedger)`]) expect(rows).toContain(row);
    expect(rows.filter((r) => r.endsWith('UNKNOWN'))).toEqual([]);
    const people = await e.query<Json>('SELECT user_id, display_name FROM transfer_user_names WHERE tenant_id = $1', [tenantId]);
    expect(people.map((p) => p['display_name'])).toEqual([UNLISTED]);
    expect(people[0]!['user_id']).not.toBe(made.ownerId);
    expect(await e.query('SELECT created_by FROM budgets WHERE tenant_id = $1', [tenantId])).toEqual([{ created_by: people[0]!['user_id'] }]);
    const again = await restored(await backup(tenantId, 'unnamed-again'));
    expect(await trail(again)).toContain(`account create: ${UNLISTED} (ClientLedger)`);
  }, 180_000);

  it('keeps several such people apart', async () => {
    const other = crypto.randomUUID();
    const tenantId = await restored(await unnamed('two', inBudgets(other)));
    const people = await e.query<Json>('SELECT user_id, display_name FROM transfer_user_names WHERE tenant_id = $1 ORDER BY display_name', [tenantId]);
    expect(people.map((p) => p['display_name'])).toEqual([`${UNLISTED} (1)`, `${UNLISTED} (2)`]);
    const [b] = await e.query<Json>('SELECT created_by FROM budgets WHERE tenant_id = $1', [tenantId]);
    const [a] = await e.query<Json>("SELECT user_id FROM audit_log WHERE tenant_id = $1 AND entity_type = 'user_super_admin'", [tenantId]);
    expect([b!['created_by'], a!['user_id']].sort()).toEqual(people.map((p) => p['user_id']).sort());
  }, 120_000);
});

describe('a backup in which the access of the person restoring it is switched off', () => {
  it('restores: they own the restored company, and everybody else has what they had', async () => {
    const tenantId = await restored(at('switched-off'));
    expect(await e.query('SELECT u.email, a.role, a.is_active FROM user_tenant_access a JOIN users u ON u.id = a.user_id WHERE a.tenant_id = $1 ORDER BY u.email', [tenantId])).toEqual([
      { email: OWNER.email, role: 'owner', is_active: true },
      { email: 'second@example.test', role: 'owner', is_active: true },
      { email: 'third@example.test', role: 'bookkeeper', is_active: false },
    ]);
  }, 120_000);
});

describe('an access row of somebody the archive does not list', () => {
  it('gives nobody access', async () => {
    const keeper = await mainAdmin('Keeper');
    const crafted = async (name: string, id: string, change: Parameters<typeof unnamed>[1] = () => undefined) => unnamed(name, (part, lines) => (part === IDENTITY_ENTRIES.access
      ? [...lines, JSON.stringify({ ...(JSON.parse(lines[0]!) as Json), id: crypto.randomUUID(), user_id: id, role: 'owner', is_active: true })] : change(part, lines)));
    const before = await everybody();
    // A user of this install, also when the rows name them: refused.
    expect(await refused(await crafted('access', keeper.id))).toEqual(['user_tenant_access']);
    expect(await refused(await crafted('access-named', keeper.id, inBudgets(keeper.id)))).toEqual(['user_tenant_access']);
    expect(await everybody()).toBe(before);
    // An id nobody has here: left out.
    const tenantId = await restored(await crafted('access-nobody', crypto.randomUUID()));
    expect(await e.query('SELECT u.email FROM user_tenant_access a JOIN users u ON u.id = a.user_id WHERE a.tenant_id = $1 ORDER BY u.email', [tenantId]))
      .toEqual([OWNER.email, 'second@example.test'].sort((a, b) => a.localeCompare(b)).map((email) => ({ email })));
  }, 180_000);
});

describe('an archive whose rows name', () => {
  it('a user of this install, its importer or another company\'s person credits none of them', async () => {
    const local = await mainAdmin('Local');
    const books = (await call('POST', '/api/v1/tenants', { name: 'Local books' }, await signIn(local)))['id'] as string;
    const namesOnly = crypto.randomUUID();
    await e.query("INSERT INTO transfer_user_names (tenant_id, user_id, display_name) VALUES ($1, $2, 'Of Local Books')", [books, namesOnly]);
    for (const id of [local.id, await ownerId(), namesOnly]) {
      const before = await everybody();
      const tenantId = await restored(await unnamed(`names-${id}`, inBudgets(id)));
      expect(await everybody([tenantId])).toBe(before);
      const [b] = await e.query<Json>(`SELECT b.created_by, n.display_name FROM budgets b JOIN transfer_user_names n ON n.tenant_id = b.tenant_id AND n.user_id = b.created_by WHERE b.tenant_id = $1`, [tenantId]);
      expect(b!['created_by']).not.toBe(id);
      expect(b!['display_name']).toContain(UNLISTED);
      expect(await e.query('SELECT 1 FROM user_tenant_access WHERE tenant_id = $1 AND user_id = $2', [tenantId, local.id])).toEqual([]);
    }
    // No export writes an id in capitals.
    expect(await refused(await unnamed('capitals', inBudgets(local.id.toUpperCase())))).toEqual(['budgets']);
  }, 300_000);

  it('one of them in transfer_user_names gives that person another id as well', async () => {
    const local = (await e.query<{ id: string }>("SELECT id FROM users WHERE email = 'local@example.test'"))[0]!.id;
    await rewriteParts(at('named'), at('listed'), passphrase, (part, lines) => (
      part === NAMES ? lines.map((l) => l.split(made.ownerId).join(local)) : inBudgets(local)(part, lines)));
    const tenantId = await restored(at('listed'));
    const [person] = await e.query<Json>("SELECT user_id FROM transfer_user_names WHERE tenant_id = $1 AND display_name = 'First Admin'", [tenantId]);
    expect(person!['user_id']).not.toBe(local);
    expect(await e.query('SELECT created_by FROM budgets WHERE tenant_id = $1', [tenantId])).toEqual([{ created_by: person!['user_id'] }]);
  }, 120_000);

  it('a record of its own, or nobody\'s reserved id, as a person is refused', async () => {
    const [account] = await linesOf(at('named'), tablePartName('accounts'));
    for (const id of [account!['id'] as string, '00000000-0000-0000-0000-000000000000']) {
      expect(await refused(await unnamed(`no-person-${id}`, inBudgets(id)))).toEqual(['budgets.created_by']);
    }
  }, 120_000);

  it('another company\'s record is refused', async () => {
    const [foreign] = await e.query<{ id: string }>("SELECT a.id FROM accounts a JOIN tenants t ON t.id = a.tenant_id WHERE t.name = 'Local books' LIMIT 1");
    const file = await unnamed('foreign', (part, lines) => {
      if (part !== tablePartName('accounts')) return undefined;
      return lines.map((l) => (l.includes('"name":"Tools"') ? l.replace(/"parent_id":null/, `"parent_id":"${foreign!.id}"`) : l));
    });
    expect(await refused(file)).toEqual(['accounts.parent_id']);
  }, 120_000);

  it('an AI connection it does not hold is refused', async () => {
    const file = await unnamed('connection', (part) => (part === tablePartName('mcp_actions') ? [JSON.stringify({
      id: crypto.randomUUID(), tenant_id: made.tenantId, company_id: made.company, connection_id: crypto.randomUUID(), status: 'done', classes: ['create'], summary: 'A change',
      steps: [], payload: '', payload_sha256: 'a'.repeat(64), account_ids: [], ref_ids: [], next_step: 0, created_at: '2026-01-01T00:00:00+00:00', updated_at: '2026-01-01T00:00:00+00:00',
    })] : undefined));
    expect(await refused(file)).toContain('mcp_actions.connection_id');
  }, 120_000);

  it('a person who is no user of it as one who may sign checks is refused', async () => {
    const file = await unnamed('signer', (part) => (part === tablePartName('check_signature_users')
      ? [JSON.stringify({ signature_id: crypto.randomUUID(), tenant_id: made.tenantId, user_id: made.ownerId, granted_by: null, created_at: '2026-01-01T00:00:00+00:00' })] : undefined));
    expect(await refused(file)).toEqual(['check_signature_users.user_id']);
  }, 120_000);
});
