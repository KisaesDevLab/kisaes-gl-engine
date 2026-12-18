// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Desktop profile — the `CL_MODE=desktop` switch used when the engine runs
 * as a local sidecar of a desktop app (ClientLedger) instead of as the
 * server appliance. See docs/DESKTOP.md for the full environment contract.
 *
 * `loadDesktopProfile()` is called first thing in bootstrap.ts, before
 * config/env.ts is imported, because several modules read directory
 * variables (UPLOAD_DIR, BACKUP_DIR, ...) at import time. It is pure apart
 * from the documented env mutations: env in, profile + mutated env out.
 *
 * When CL_MODE is unset (or `server`) the loader returns the server profile
 * and does not touch the environment at all — the appliance path is
 * unchanged.
 *
 * This module must stay free of imports from config/env.ts, db/ and any
 * service: bootstrap.ts loads it before the environment is validated.
 */

import crypto from 'node:crypto';
import path from 'node:path';

export type EngineMode = 'server' | 'desktop';
export type QueueBackend = 'bullmq' | 'pgboss' | 'none';
export type OfflineSetting = 'auto' | 'on' | 'off';

export interface DesktopBind {
  /** IP literal without brackets, e.g. `127.0.0.1` or `::1`. */
  host: string;
  /** 0 asks the OS for a free port; the real port is printed in the ready line. */
  port: number;
}

export interface DesktopProfile {
  mode: EngineMode;
  queueBackend: QueueBackend;
  /** Only set in desktop mode. */
  bind: DesktopBind | null;
  dataDir: string | null;
  logFile: string | null;
  logMaxBytes: number;
  logKeep: number;
  offline: OfflineSetting;
  lan: boolean;
  requireNonSuperuser: boolean;
  /** CL_REVOKE_SESSIONS_ON_START=1: preflight deletes every session row (session-secret-generation-v1). */
  revokeSessionsOnStart: boolean;
}

/** Configuration error: bootstrap prints one fatal JSON line and exits 78. */
export class DesktopConfigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DesktopConfigError';
    this.code = code;
  }
}

/** sysexits.h EX_CONFIG — configuration problem; restarting will not help. */
export const EXIT_CONFIG = 78;

const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_LOG_KEEP = 5;
// ≥ 256 bits: 43+ base64url characters (64 hex characters also match).
const TOKEN_RE = /^[A-Za-z0-9_-]{43,512}$/;

/** Proxy variables removed from the environment in desktop mode (any case). */
export const PROXY_ENV: ReadonlySet<string> = new Set([
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'FTP_PROXY', 'GLOBAL_AGENT_HTTP_PROXY',
]);

let current: DesktopProfile | null = null;
// SHA-256 of the launch token. The raw token never leaves this module's
// closure except through the secret scrubber registration in bootstrap.
let tokenDigest: Buffer | null = null;
let rawTokenForScrubber: string | null = null;
// SHA-256 of the workstation token (CL_LAN_TOKEN, LAN mode only).
let lanTokenDigest: Buffer | null = null;
let rawLanTokenForScrubber: string | null = null;

function parseQueueBackend(raw: string | undefined, fallback: QueueBackend): QueueBackend {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return fallback;
  if (v === 'bullmq' || v === 'pgboss' || v === 'none') return v;
  throw new DesktopConfigError(
    'QUEUE_BACKEND_INVALID',
    `QUEUE_BACKEND must be "bullmq", "pgboss" or "none" (got "${raw}").`,
  );
}

function isLoopback(host: string): boolean {
  if (host === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!m && m.slice(1).every((o) => Number(o) <= 255);
}

/** Parse `127.0.0.1:3001`, `[::1]:0`, `0.0.0.0:3001`, `[::]:0`. IP literals only. */
export function parseBind(raw: string): DesktopBind {
  const v = raw.trim();
  let host: string;
  let portStr: string;
  const v6 = /^\[([0-9A-Fa-f:.]+)\]:(\d{1,5})$/.exec(v);
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(v);
  if (v6) {
    host = v6[1]!.toLowerCase();
    portStr = v6[2]!;
  } else if (v4) {
    host = v4[1]!;
    portStr = v4[2]!;
    if (!host.split('.').every((o) => Number(o) <= 255)) {
      throw new DesktopConfigError('CL_BIND_INVALID', `CL_BIND has an invalid IPv4 address: "${raw}".`);
    }
  } else {
    throw new DesktopConfigError(
      'CL_BIND_INVALID',
      `CL_BIND must be "<ipv4>:<port>" or "[<ipv6>]:<port>" (got "${raw}").`,
    );
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new DesktopConfigError('CL_BIND_INVALID', `CL_BIND port must be 0-65535 (got "${portStr}").`);
  }
  return { host, port };
}

function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) <= 0) {
    throw new DesktopConfigError('CL_ENV_INVALID', `${name} must be a positive integer (got "${raw}").`);
  }
  return Number(raw);
}

function serverProfile(env: NodeJS.ProcessEnv): DesktopProfile {
  return {
    mode: 'server',
    queueBackend: parseQueueBackend(env['QUEUE_BACKEND'], 'bullmq'),
    bind: null,
    dataDir: null,
    logFile: null,
    logMaxBytes: DEFAULT_LOG_MAX_BYTES,
    logKeep: DEFAULT_LOG_KEEP,
    offline: 'off',
    lan: false,
    requireNonSuperuser: false,
    revokeSessionsOnStart: false,
  };
}

/**
 * Read the CL_* contract from `env`, apply desktop defaults to it, and
 * remember the result as the process profile. Throws DesktopConfigError on
 * an invalid desktop configuration. Server mode never mutates `env`.
 */
export function loadDesktopProfile(env: NodeJS.ProcessEnv = process.env): DesktopProfile {
  const modeRaw = (env['CL_MODE'] ?? '').trim().toLowerCase();
  if (modeRaw === '' || modeRaw === 'server') {
    current = serverProfile(env);
    tokenDigest = null;
    rawTokenForScrubber = null;
    lanTokenDigest = null;
    rawLanTokenForScrubber = null;
    return current;
  }
  if (modeRaw !== 'desktop') {
    throw new DesktopConfigError('CL_MODE_INVALID', `CL_MODE must be "desktop" or unset (got "${env['CL_MODE']}").`);
  }

  // --- launch token: validate, capture, remove from the environment -----
  const token = env['CL_TOKEN'];
  delete env['CL_TOKEN'];
  if (!token) {
    throw new DesktopConfigError('CL_TOKEN_REQUIRED', 'CL_TOKEN is required in desktop mode.');
  }
  if (!TOKEN_RE.test(token)) {
    throw new DesktopConfigError(
      'CL_TOKEN_INVALID',
      'CL_TOKEN must be at least 43 base64url characters or 64 hex characters (256 bits).',
    );
  }

  // --- bind address --------------------------------------------------------
  const bindRaw = env['CL_BIND'];
  if (!bindRaw || bindRaw.trim() === '') {
    throw new DesktopConfigError('CL_BIND_REQUIRED', 'CL_BIND is required in desktop mode (e.g. 127.0.0.1:0).');
  }
  const bind = parseBind(bindRaw);
  // LAN mode (U-289, lan-profile-v1): the engine itself never faces the LAN.
  // The desktop app's host proxy terminates mutually pinned TLS on the
  // private interface and forwards each request to this loopback engine
  // with the second launch token, CL_LAN_TOKEN, which marks the request as
  // coming from a workstation. So the bind stays loopback in every mode.
  const lanRaw = (env['CL_LAN'] ?? '').trim();
  if (lanRaw !== '' && lanRaw !== '0' && lanRaw !== '1') {
    throw new DesktopConfigError('CL_ENV_INVALID', `CL_LAN must be 1 or unset (got "${env['CL_LAN']}").`);
  }
  const lan = lanRaw === '1';
  const lanToken = env['CL_LAN_TOKEN'];
  delete env['CL_LAN_TOKEN'];
  if (lan) {
    if (!lanToken) {
      throw new DesktopConfigError('CL_LAN_TOKEN_REQUIRED', 'CL_LAN_TOKEN is required with CL_LAN=1.');
    }
    if (!TOKEN_RE.test(lanToken)) {
      throw new DesktopConfigError(
        'CL_LAN_TOKEN_INVALID',
        'CL_LAN_TOKEN must be at least 43 base64url characters or 64 hex characters (256 bits).',
      );
    }
    if (lanToken === token) {
      throw new DesktopConfigError('CL_LAN_TOKEN_INVALID', 'CL_LAN_TOKEN must differ from CL_TOKEN.');
    }
  } else if (lanToken) {
    throw new DesktopConfigError('CL_ENV_CONFLICT', 'CL_LAN_TOKEN is only accepted with CL_LAN=1.');
  }
  if (!isLoopback(bind.host)) {
    throw new DesktopConfigError(
      'CL_BIND_NOT_LOOPBACK',
      `CL_BIND ${bindRaw} is not a loopback address (127.0.0.0/8 or ::1).`,
    );
  }

  // --- data directory --------------------------------------------------------
  const dataDirRaw = env['CL_DATA_DIR'];
  if (!dataDirRaw || dataDirRaw.trim() === '') {
    throw new DesktopConfigError('CL_DATA_DIR_REQUIRED', 'CL_DATA_DIR is required in desktop mode.');
  }
  // Absolute only: a relative path would depend on the engine's working
  // directory, which the desktop app does not promise.
  if (!path.isAbsolute(dataDirRaw.trim())) {
    throw new DesktopConfigError('CL_DATA_DIR_INVALID', 'CL_DATA_DIR must be an absolute path.');
  }
  const dataDir = path.resolve(dataDirRaw.trim());

  // --- conflicting server-only switches ---------------------------------------
  if (env['RATE_LIMIT_REDIS'] === '1') {
    throw new DesktopConfigError('CL_ENV_CONFLICT', 'RATE_LIMIT_REDIS=1 is not supported in desktop mode (no Redis).');
  }
  if ((env['VIBE_AI_MODE'] ?? '').trim() === 'router') {
    throw new DesktopConfigError('CL_ENV_CONFLICT', 'VIBE_AI_MODE=router is not supported in desktop mode.');
  }
  // Durable Postgres-backed jobs by default; `none` stays available.
  const queueBackend = parseQueueBackend(env['QUEUE_BACKEND'], 'pgboss');
  if (queueBackend === 'bullmq') {
    throw new DesktopConfigError('CL_ENV_CONFLICT', 'QUEUE_BACKEND=bullmq needs Redis and is not supported in desktop mode.');
  }

  const offlineRaw = (env['CL_OFFLINE'] ?? 'auto').trim().toLowerCase();
  if (offlineRaw !== 'auto' && offlineRaw !== 'on' && offlineRaw !== 'off') {
    throw new DesktopConfigError('CL_ENV_INVALID', `CL_OFFLINE must be auto, on or off (got "${env['CL_OFFLINE']}").`);
  }

  const logMaxBytes = parsePositiveInt('CL_LOG_MAX_BYTES', env['CL_LOG_MAX_BYTES'], DEFAULT_LOG_MAX_BYTES);
  const logKeep = parsePositiveInt('CL_LOG_KEEP', env['CL_LOG_KEEP'], DEFAULT_LOG_KEEP);
  const logFileRaw = (env['CL_LOG_FILE'] ?? '').trim();
  if (logFileRaw !== '' && !path.isAbsolute(logFileRaw)) {
    throw new DesktopConfigError('CL_LOG_FILE_INVALID', 'CL_LOG_FILE must be an absolute path.');
  }
  const logFile = logFileRaw !== '' ? path.resolve(logFileRaw) : null;

  // --- env mutations (documented in docs/DESKTOP.md) -----------------------------
  const setDefault = (key: string, value: string) => {
    if (env[key] === undefined || env[key] === '') env[key] = value;
  };
  setDefault('DATA_DIR', dataDir);
  setDefault('UPLOAD_DIR', path.join(dataDir, 'uploads'));
  setDefault('BACKUP_DIR', path.join(dataDir, 'backups'));
  setDefault('CONFIG_DIR', path.join(dataDir, 'config'));
  setDefault('STORAGE_CACHE_DIR', path.join(dataDir, 'cache'));
  setDefault('CL_ARCHIVE_DIR', path.join(dataDir, 'archives'));
  // Forced: no breach lookups (phone-home), no worker container, no
  // screen share (needs Redis pub/sub).
  env['HIBP_DISABLED'] = '1';
  env['EXPECT_WORKER'] = 'false';
  env['SHARE_ENABLED'] = 'false';
  env['QUEUE_BACKEND'] = queueBackend;
  // Proxy variables would route outbound traffic through a proxy host,
  // and a loopback proxy would carry it past the egress guard (which only
  // sees the connection to the proxy). Removed, in every spelling.
  for (const key of Object.keys(env)) {
    if (PROXY_ENV.has(key.toUpperCase())) delete env[key];
  }
  // env.ts validates PORT; keep it consistent with the bind address.
  env['PORT'] = String(bind.port);

  tokenDigest = crypto.createHash('sha256').update(token, 'utf8').digest();
  rawTokenForScrubber = token;
  lanTokenDigest = lan && lanToken ? crypto.createHash('sha256').update(lanToken, 'utf8').digest() : null;
  rawLanTokenForScrubber = lan && lanToken ? lanToken : null;
  current = {
    mode: 'desktop',
    queueBackend,
    bind,
    dataDir,
    logFile,
    logMaxBytes,
    logKeep,
    offline: offlineRaw,
    lan,
    requireNonSuperuser: env['CL_REQUIRE_NON_SUPERUSER'] === '1',
    revokeSessionsOnStart: env['CL_REVOKE_SESSIONS_ON_START'] === '1',
  };
  return current;
}

/**
 * The process profile. Loads lazily from process.env when bootstrap did not
 * run (scripts, the worker package, tests importing modules directly).
 */
export function desktopProfile(): DesktopProfile {
  return current ?? loadDesktopProfile(process.env);
}

export function isDesktop(): boolean {
  return desktopProfile().mode === 'desktop';
}

export function queueBackend(): QueueBackend {
  return desktopProfile().queueBackend;
}

/**
 * Whether any Redis client may be constructed. Always true for the server
 * appliance with its default configuration (unchanged behavior). False in
 * desktop mode, and for a server install that opted out of Redis by
 * choosing QUEUE_BACKEND=none without a REDIS_URL.
 */
export function redisEnabled(): boolean {
  const p = desktopProfile();
  if (p.mode === 'desktop') return false;
  if (p.queueBackend !== 'bullmq' && !process.env['REDIS_URL']) return false;
  return true;
}

/**
 * Constant-time check of an `X-CL-Token` header value. Both sides are
 * hashed first so the comparison length never depends on the input.
 */
export function verifyDesktopToken(header: string | string[] | undefined): boolean {
  return matchDesktopToken(header) === 'host';
}

/**
 * Which launch token an `X-CL-Token` header carries: `host` (CL_TOKEN),
 * `workstation` (CL_LAN_TOKEN, LAN mode only) or null. Both digests are
 * always compared, in constant time, so the answer's timing does not tell
 * which token (if any) matched.
 */
export function matchDesktopToken(header: string | string[] | undefined): 'host' | 'workstation' | null {
  if (!tokenDigest) return null;
  const candidate = typeof header === 'string' && header.length > 0
    ? crypto.createHash('sha256').update(header, 'utf8').digest()
    : null;
  // A missing header still burns both comparisons.
  const probe = candidate ?? tokenDigest;
  const host = crypto.timingSafeEqual(probe, tokenDigest);
  const ws = crypto.timingSafeEqual(probe, lanTokenDigest ?? tokenDigest);
  if (!candidate) return null;
  if (host) return 'host';
  if (lanTokenDigest && ws) return 'workstation';
  return null;
}

/**
 * Desktop mode never writes boot secrets (the recovery file, the sentinel,
 * a .env): the desktop app keeps them in the OS keychain. The appliance
 * writers call this first so a route or code path that was missed in the
 * feature profile still cannot put them on disk. No-op on the server.
 */
export function assertNoSecretWriteInDesktop(what: string): void {
  if (desktopProfile().mode === 'desktop') {
    throw new Error(`${what} is not written in desktop mode (the desktop app keeps secrets in the OS keychain).`);
  }
}

/** The raw launch token, for registration with the secret scrubber only. */
export function desktopTokenForScrubber(): string | null {
  return rawTokenForScrubber;
}

/** The raw workstation token (LAN mode), for registration with the secret scrubber only. */
export function desktopLanTokenForScrubber(): string | null {
  return rawLanTokenForScrubber;
}

/** Test hook: forget the cached profile and token. */
export function _resetDesktopProfileForTests(): void {
  current = null;
  tokenDigest = null;
  rawTokenForScrubber = null;
  lanTokenDigest = null;
  rawLanTokenForScrubber = null;
}
