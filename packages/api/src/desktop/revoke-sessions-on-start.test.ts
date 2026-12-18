// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// session-secret-generation-v1: CL_REVOKE_SESSIONS_ON_START=1 ends every
// session in the desktop preflight (the first start after a full restore),
// API keys untouched; ignored in server mode. Runs on its own database (the
// LAN harness), since it deletes every session row.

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
    const before = await counts();
    expect(before.sessions).toBeGreaterThan(0);

    loadProfile(profile, {});
    expect(profile.desktopProfile().revokeSessionsOnStart).toBe(false);
    expect(await revokeSessionsOnStart()).toBeNull();

    profile.loadDesktopProfile({ CL_MODE: 'server', CL_REVOKE_SESSIONS_ON_START: '1' });
    expect(await revokeSessionsOnStart()).toBeNull();
    expect(await counts()).toEqual(before);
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
});
