// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// session-secret-generation-v1: CL_REVOKE_SESSIONS_ON_START=1 ends every
// session in the desktop preflight (the first start after a full restore),
// API keys untouched; ignored in server mode. The main Admin's link to a firm
// (portal-reset-v1) is removed with them. Runs on its own database (the LAN
// harness), since it deletes every session row.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import { startLanEngine, HOST_TOKEN, LAN_TOKEN, type LanEngine } from './lan.test-support.js';

let e: LanEngine;

beforeAll(async () => {
  e = await startLanEngine();
}, 300_000);

afterAll(async () => {
  await e?.close();
});

async function seed(): Promise<{ refreshToken: string }> {
  const auth = await import('../services/auth.service.js');
  const [u] = await e.query<{ id: string; tenant_id: string }>("SELECT id, tenant_id FROM users WHERE user_type <> 'agent' LIMIT 1");
  // Two sessions under this secret, and one without a fingerprint (a backup from an older engine).
  await auth.issueSession({ userId: u!.id, tenantId: u!.tenant_id, role: 'owner' });
  const old = await auth.issueSession({ userId: u!.id, tenantId: u!.tenant_id, role: 'owner' });
  const h = crypto.createHash('sha256').update(old.refreshToken).digest('hex');
  await e.query('UPDATE sessions SET secret_fp = NULL WHERE refresh_token_hash = $1', [h]);
  await e.query(
    `INSERT INTO api_keys (tenant_id, user_id, name, key_prefix, key_hash) VALUES ($1, $2, 'revoke-test', 'kb_revoke', $3)`,
    [u!.tenant_id, u!.id, crypto.randomBytes(32).toString('hex')],
  );
  return { refreshToken: old.refreshToken };
}

async function counts() {
  const [s] = await e.query<{ n: string }>('SELECT COUNT(*) AS n FROM sessions');
  const [k] = await e.query<{ n: string }>('SELECT COUNT(*) AS n FROM api_keys');
  return { sessions: Number(s!.n), apiKeys: Number(k!.n) };
}

/** The row a restored database brings back. */
async function linked(userId?: string): Promise<string> {
  const id = userId ?? (await e.query<{ id: string }>("SELECT id FROM users WHERE user_type <> 'agent' LIMIT 1"))[0]!.id;
  await e.query('DELETE FROM desktop_portal_reset');
  await e.query(`INSERT INTO desktop_portal_reset (user_id, firm_id, firm_name) VALUES ($1, 'firm_01JABCDEFGHJKMNPQRSTVWXYZ0', 'Example CPA')`, [id]);
  return id;
}
const links = async () => (await e.query('SELECT 1 FROM desktop_portal_reset')).length;
const unlinkRows = () => e.query<{ tenant_id: string; entity_id: string; after_data: string }>(
  "SELECT tenant_id, entity_id, after_data FROM audit_log WHERE entity_type = 'user_portal_reset_link'");

function loadProfile(profile: typeof import('./profile.js'), extra: Record<string, string>) {
  profile.loadDesktopProfile({
    CL_MODE: 'desktop', CL_TOKEN: HOST_TOKEN, CL_LAN: '1', CL_LAN_TOKEN: LAN_TOKEN, CL_BIND: '127.0.0.1:0',
    CL_DATA_DIR: process.env['DATA_DIR']!, ...extra,
  });
}

describe('CL_REVOKE_SESSIONS_ON_START (session-secret-generation-v1)', () => {
  it('is off by default and ignored in server mode', async () => {
    const profile = await import('./profile.js');
    const { revokeSessionsOnStart } = await import('../startup/preflight.js');
    await seed();
    await linked();
    const before = await counts();
    expect(before.sessions).toBeGreaterThan(0);

    loadProfile(profile, {});
    expect(profile.desktopProfile().revokeSessionsOnStart).toBe(false);
    expect(await revokeSessionsOnStart()).toBeNull();

    profile.loadDesktopProfile({ CL_MODE: 'server', CL_REVOKE_SESSIONS_ON_START: '1' });
    expect(await revokeSessionsOnStart()).toBeNull();
    expect(await counts()).toEqual(before);
    expect(await links()).toBe(1);
    expect(await unlinkRows()).toEqual([]);
    loadProfile(profile, {});
  });

  it('the desktop preflight ends every session (fingerprint or not) and keeps API keys', async () => {
    const profile = await import('./profile.js');
    const { runDesktopPreflight } = await import('../startup/preflight.js');
    const { refreshToken } = await seed();
    const before = await counts();
    expect(before.sessions).toBeGreaterThan(0);

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      loadProfile(profile, { CL_REVOKE_SESSIONS_ON_START: '1' });
      const r = await runDesktopPreflight();
      expect(r.status).toBe('ok');
      const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('sessions_revoked'));
      expect(JSON.parse(line!)).toEqual({ event: 'sessions_revoked', reason: 'CL_REVOKE_SESSIONS_ON_START', count: before.sessions });
    } finally {
      log.mockRestore();
      warn.mockRestore();
      loadProfile(profile, {});
    }
    expect(await counts()).toEqual({ sessions: 0, apiKeys: before.apiKeys });

    // The fingerprint-less row from the "older backup" no longer refreshes.
    const res = await e.call('host', '/api/v1/auth/refresh', { method: 'POST', body: { refreshToken } });
    expect(res.status).toBe(401);
  });

  it('removes the link to a firm, with an audit row; without one there is nothing to record', async () => {
    const profile = await import('./profile.js');
    const { revokeSessionsOnStart } = await import('../startup/preflight.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await e.query("DELETE FROM audit_log WHERE entity_type = 'user_portal_reset_link'");
    try {
      loadProfile(profile, { CL_REVOKE_SESSIONS_ON_START: '1' });
      await e.query('DELETE FROM desktop_portal_reset');
      expect(await revokeSessionsOnStart()).not.toBeNull();
      expect(await unlinkRows()).toEqual([]);

      const userId = await linked();
      expect(await revokeSessionsOnStart()).not.toBeNull();
      expect(await links()).toBe(0);
      const rows = await unlinkRows();
      expect(rows.map((r) => [r.tenant_id, r.entity_id, JSON.parse(r.after_data)])).toEqual([[e.company, userId,
        { linked: false, firmId: 'firm_01JABCDEFGHJKMNPQRSTVWXYZ0', firmName: 'Example CPA', reason: 'restore' }]]);

      // A link whose user is not in the restored database goes too.
      await linked(crypto.randomUUID());
      expect(await revokeSessionsOnStart()).toBe(0);
      expect(await links()).toBe(0);
      expect(await unlinkRows()).toHaveLength(1);
    } finally {
      log.mockRestore();
      loadProfile(profile, {});
    }
  });

  it('a link that cannot be removed stops the start, and nothing is half done', async () => {
    const profile = await import('./profile.js');
    const { runDesktopPreflight } = await import('../startup/preflight.js');
    await seed();
    await linked();
    const before = await counts();
    await e.query(`CREATE FUNCTION keep_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'kept'; END $$`);
    await e.query('CREATE TRIGGER keep_link BEFORE DELETE ON desktop_portal_reset FOR EACH ROW EXECUTE FUNCTION keep_link()');
    const spies = (['log', 'warn'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try {
      loadProfile(profile, { CL_REVOKE_SESSIONS_ON_START: '1' });
      expect(await runDesktopPreflight()).toMatchObject({ status: 'blocked', code: 'SESSIONS_REVOKE_FAILED' });
      expect(await counts()).toEqual(before);
    } finally {
      spies.forEach((s) => s.mockRestore());
      loadProfile(profile, {});
      await e.query('DROP TRIGGER keep_link ON desktop_portal_reset');
      await e.query('DROP FUNCTION keep_link()');
    }
  });
});
