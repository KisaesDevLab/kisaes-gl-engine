// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import type { Request, Response, NextFunction } from 'express';
import { env } from '../config/env.js';
import { pool } from './index.js';
import { DESKTOP_CONNECT_TIMEOUT_MS, isPoolTimeout, resolveConnectTimeoutMs } from './pool-timeout.js';
import { errorHandler } from '../middleware/error-handler.js';

// U-345b (ClientLedger resource review S1): the main pool gives up waiting
// for a connection after DB_CONNECT_TIMEOUT_MS and the request ends in 503
// DB_BUSY instead of hanging.

function fakeRes() {
  const out: { status?: number; headers: Record<string, string>; body?: unknown } = { headers: {} };
  const res = {
    status(s: number) { out.status = s; return res; },
    set(k: string, v: string) { out.headers[k] = v; return res; },
    json(b: unknown) { out.body = b; return res; },
  };
  return { res: res as unknown as Response, out };
}

function handle(err: unknown) {
  const { res, out } = fakeRes();
  errorHandler(err as Error, { path: '/api/v1/x' } as Request, res, (() => undefined) as NextFunction);
  return out;
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => undefined);
});

describe('main pool connection timeout (U-345b)', () => {
  it('desktop waits 30 s by default, a server keeps no limit, an explicit value wins', () => {
    expect(resolveConnectTimeoutMs(undefined, true)).toBe(DESKTOP_CONNECT_TIMEOUT_MS);
    expect(DESKTOP_CONNECT_TIMEOUT_MS).toBe(30_000);
    expect(resolveConnectTimeoutMs(undefined, false)).toBe(0);
    expect(resolveConnectTimeoutMs(5000, false)).toBe(5000);
    expect(resolveConnectTimeoutMs(0, true)).toBe(0);
  });

  it('the main pool uses the resolved value (tests run in server mode)', () => {
    expect(pool.options.connectionTimeoutMillis ?? 0).toBe(resolveConnectTimeoutMs(env.DB_CONNECT_TIMEOUT_MS, false));
  });

  it('a full pool times out with an error the handler answers 503 DB_BUSY', async () => {
    const small = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 100 });
    cleanups.push(() => small.end());
    const held = await small.connect();
    cleanups.push(async () => held.release());

    const raw = await small.connect().then(() => null, (e: unknown) => e);
    expect(isPoolTimeout(raw)).toBe(true);

    // Through drizzle, as services see it (it may wrap the pg error as `cause`).
    const viaDrizzle = await drizzle(small).execute(sql`select 1`).then(() => null, (e: unknown) => e);
    expect(viaDrizzle).not.toBeNull();
    expect(isPoolTimeout(viaDrizzle)).toBe(true);

    const out = handle(viaDrizzle);
    expect(out.status).toBe(503);
    expect(out.headers['Retry-After']).toBe('5');
    expect(out.body).toEqual({ error: { code: 'DB_BUSY', message: expect.stringMatching(/busy/) } });
  });

  it('a server that accepts but never answers times out the same way', async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((s) => { sockets.add(s); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }));
    const port = (server.address() as net.AddressInfo).port;

    const silent = new pg.Pool({ host: '127.0.0.1', port, user: 'x', database: 'x', max: 1, connectionTimeoutMillis: 100 });
    cleanups.push(() => silent.end());
    const err = await silent.connect().then(() => null, (e: unknown) => e);
    expect(isPoolTimeout(err)).toBe(true);
    expect(handle(err).status).toBe(503);
  });

  it('other errors are not taken for a pool timeout', () => {
    expect(isPoolTimeout(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isPoolTimeout({ code: '40P01' })).toBe(false);
    expect(isPoolTimeout(null)).toBe(false);
    expect(handle(new Error('boom')).status).toBe(500);
  });
});
