// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseEnv } from './env.js';

// The server appliance must see exactly the configuration it saw before the
// desktop profile existed. The fixture was produced by the PRE-change
// env.ts (engine 13ebd2ba) from SERVER_INPUT below, so any changed default
// or newly-required variable fails this test. The only allowed difference
// are the new QUEUE_BACKEND, MAX_SESSIONS_PER_USER, MCP_OAUTH_REDIRECT_ALLOWLIST,
// QUEUE_POLL_SECONDS, DB_POOL_MAX and SCHEDULERS_IN_WORKER keys with their
// server defaults, and the Live Help SHARE_ENABLED default (on with Redis)
// with its SHARE_CODE_FLOW key.

const here = dirname(fileURLToPath(import.meta.url));
const baseline = JSON.parse(
  readFileSync(join(here, '__fixtures__', 'env-server-baseline.json'), 'utf8'),
) as Record<string, unknown>;

const SERVER_INPUT = {
  DATABASE_URL: 'postgresql://u:p@db:5432/books',
  REDIS_URL: 'redis://redis:6379',
  JWT_SECRET: '0123456789abcdef0123456789abcdef',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  PLAID_ENCRYPTION_KEY: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6a7b8c9d0e1f2a3b4c5d6a7b8c9d0e1f2',
};

function sorted(o: Record<string, unknown>): string {
  return JSON.stringify(o, Object.keys(o).sort());
}

describe('env.ts server defaults (CL_MODE unset)', () => {
  it('parses a server environment exactly as before, plus QUEUE_BACKEND=bullmq', () => {
    const r = parseEnv({ ...SERVER_INPUT });
    expect(r.success).toBe(true);
    if (!r.success) return;
    const { QUEUE_BACKEND, MAX_SESSIONS_PER_USER, MCP_OAUTH_REDIRECT_ALLOWLIST, QUEUE_POLL_SECONDS, DB_POOL_MAX, SCHEDULERS_IN_WORKER, SHARE_ENABLED, SHARE_CODE_FLOW, ...rest } =
      r.data as Record<string, unknown>;
    // Live Help (2026-12): screen sharing is on by default where Redis is set
    // (a firm admin still turns Help on); the old code-and-approve share stays
    // off unless SHARE_ENABLED=true is set explicitly.
    expect(SHARE_ENABLED).toBe(true);
    expect(SHARE_CODE_FLOW).toBe(false);
    const { SHARE_ENABLED: _wasOff, ...expected } = baseline;
    expect(_wasOff).toBe(false);
    expect(QUEUE_BACKEND).toBe('bullmq');
    // U-345: the pg-boss poll and the main pool size became configurable; the
    // server keeps the old constants (2 s, 20 connections).
    expect(QUEUE_POLL_SECONDS).toBe(2);
    expect(DB_POOL_MAX).toBe(20);
    // Scaling review: off by default, so the API still runs every scheduler.
    expect(SCHEDULERS_IN_WORKER).toBe('0');
    // U-290: the session cap became configurable; the server keeps the old constant, 3.
    expect(MAX_SESSIONS_PER_USER).toBe(3);
    // MCP connectors: a new key. Nothing reads it until an admin turns OAuth
    // sign-in on, so an existing server behaves as before.
    expect(MCP_OAUTH_REDIRECT_ALLOWLIST).toBe('https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback');
    expect(sorted(rest)).toBe(sorted(expected));
  });

  it('U-345: QUEUE_POLL_SECONDS and DB_POOL_MAX parse and are bounded', () => {
    const ok = parseEnv({ ...SERVER_INPUT, QUEUE_POLL_SECONDS: '15', DB_POOL_MAX: '10' });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.QUEUE_POLL_SECONDS).toBe(15);
      expect(ok.data.DB_POOL_MAX).toBe(10);
    }
    expect(parseEnv({ ...SERVER_INPUT, QUEUE_POLL_SECONDS: '0.1' }).success).toBe(false);
    expect(parseEnv({ ...SERVER_INPUT, DB_POOL_MAX: '1' }).success).toBe(false);
    expect(parseEnv({ ...SERVER_INPUT, DB_POOL_MAX: '7.5' }).success).toBe(false);
  });

  it('U-345b: DB_CONNECT_TIMEOUT_MS is unset on a server unless given, and bounded', () => {
    const r = parseEnv({ ...SERVER_INPUT });
    expect(r.success && r.data.DB_CONNECT_TIMEOUT_MS).toBeUndefined();
    const ok = parseEnv({ ...SERVER_INPUT, DB_CONNECT_TIMEOUT_MS: '5000' });
    expect(ok.success && ok.data.DB_CONNECT_TIMEOUT_MS).toBe(5000);
    expect(parseEnv({ ...SERVER_INPUT, DB_CONNECT_TIMEOUT_MS: '0' }).success).toBe(true);
    expect(parseEnv({ ...SERVER_INPUT, DB_CONNECT_TIMEOUT_MS: '-1' }).success).toBe(false);
    expect(parseEnv({ ...SERVER_INPUT, DB_CONNECT_TIMEOUT_MS: '1.5' }).success).toBe(false);
  });

  it('still requires REDIS_URL with the default (bullmq) backend', () => {
    const { REDIS_URL: _drop, ...noRedis } = SERVER_INPUT;
    void _drop;
    const r = parseEnv(noRedis);
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.flatten().fieldErrors['REDIS_URL']?.[0]).toMatch(/Required/);
  });

  it('still rejects a non-redis REDIS_URL', () => {
    const r = parseEnv({ ...SERVER_INPUT, REDIS_URL: 'http://redis:6379' });
    expect(r.success).toBe(false);
  });

  it('QUEUE_BACKEND=none makes REDIS_URL optional', () => {
    const { REDIS_URL: _drop, ...noRedis } = SERVER_INPUT;
    void _drop;
    const r = parseEnv({ ...noRedis, QUEUE_BACKEND: 'none' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.REDIS_URL).toBeUndefined();
  });

  it('QUEUE_BACKEND=none still requires REDIS_URL for RATE_LIMIT_REDIS=1 or SHARE_ENABLED', () => {
    const { REDIS_URL: _drop, ...noRedis } = SERVER_INPUT;
    void _drop;
    expect(parseEnv({ ...noRedis, QUEUE_BACKEND: 'none', RATE_LIMIT_REDIS: '1' }).success).toBe(false);
    expect(parseEnv({ ...noRedis, QUEUE_BACKEND: 'none', SHARE_ENABLED: 'true' }).success).toBe(false);
  });

  it('QUEUE_BACKEND=pgboss needs no REDIS_URL either', () => {
    const { REDIS_URL: _drop, ...noRedis } = SERVER_INPUT;
    void _drop;
    const r = parseEnv({ ...noRedis, QUEUE_BACKEND: 'pgboss' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.QUEUE_BACKEND).toBe('pgboss');
  });

  it('rejects an unknown QUEUE_BACKEND', () => {
    expect(parseEnv({ ...SERVER_INPUT, QUEUE_BACKEND: 'kafka' }).success).toBe(false);
  });

  it('ENGINE_COMMIT is optional and passed through', () => {
    const r = parseEnv({ ...SERVER_INPUT, ENGINE_COMMIT: '13ebd2ba' });
    expect(r.success && r.data.ENGINE_COMMIT).toBe('13ebd2ba');
  });
});
