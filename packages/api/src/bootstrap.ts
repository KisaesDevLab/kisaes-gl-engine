// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Application entrypoint. Replaces the pre-Phase-A `src/index.ts` as the
 * file pointed to by package.json `main` / `start` and the Dockerfile CMD.
 *
 * The first thing this file does is check that the required env vars are
 * present. Because `config/env.ts` calls `process.exit(1)` on missing vars
 * at import time, we MUST NOT statically import anything that transitively
 * imports it. `process.env` is read directly here, and every further step
 * is a dynamic import so the import chain is deferred until we know it is
 * safe to load.
 *
 * Order:
 *   0. load the desktop profile (desktop/profile.ts). With CL_MODE=desktop
 *      the egress guard is installed next (desktop/egress-guard.ts), and
 *      the rest of this list is replaced by startDesktop() below: no
 *      fallback apps, one JSON fatal line + exit code on any problem.
 *   1. read process.env for DATABASE_URL, JWT_SECRET, ENCRYPTION_KEY
 *   2. if any is missing:
 *      - read the sentinel header (no DB, no env required)
 *      - if the sentinel exists → serve `createEnvMissingApp` so the
 *        operator can paste their recovery key and rebuild /data/config/.env
 *      - if no sentinel → print a plain error and exit, since there's
 *        nothing to recover yet
 *   3. if all present → dynamic-import `./startup/preflight.js` (pulls in
 *      env.ts safely) → run preflight → either start the normal app via
 *      `./index.js` or the Phase A `createDiagnosticApp` for block states
 *
 * Keeping this file small (and with zero static imports from env/db) is
 * the load-bearing piece of the Phase B recovery story. If you add imports
 * here, make sure they stay env-free.
 */

// Every var that will trip Zod validation in env.ts. Listed here so the
// pre-check catches them before any module import chain runs — otherwise
// the operator sees a dense "Invalid environment variables: { FOO: ['Required'] }"
// dump instead of the friendly "copy .env.example" message below. Keep in
// sync with the required fields in config/env.ts.
const REQUIRED_ENV_VARS = [
  'DATABASE_URL',
  'JWT_SECRET',
  'ENCRYPTION_KEY',
  'PLAID_ENCRYPTION_KEY',
] as const;

async function main(): Promise<void> {
  // --- Desktop profile (CL_MODE) ----------------------------------------
  // Must run before anything reads directory variables or env.ts: it fills
  // DATA_DIR/UPLOAD_DIR/... under CL_DATA_DIR and removes CL_TOKEN from
  // the environment. With CL_MODE unset this is a no-op (server appliance).
  // All of these modules are env-free.
  const { loadDesktopProfile, DesktopConfigError, desktopTokenForScrubber } = await import('./desktop/profile.js');
  const { desktopFatal } = await import('./desktop/fatal.js');
  let profile;
  try {
    profile = loadDesktopProfile();
  } catch (err) {
    if (err instanceof DesktopConfigError) desktopFatal(err.code, err.message);
    throw err;
  }

  if (profile.mode === 'desktop') {
    // Default-deny egress guard (desktop/egress-guard.ts) BEFORE any other
    // engine module loads, so no module can open a connection to a host
    // the owner did not turn on — not even at import time. Allowed:
    // loopback, the DATABASE_URL host and CL_EGRESS_ALLOW; features add
    // their own host at runtime once the owner enables them.
    try {
      const { installEgressGuard } = await import('./desktop/egress-guard.js');
      installEgressGuard({
        databaseUrl: process.env['DATABASE_URL'],
        allow: process.env['CL_EGRESS_ALLOW'],
        // CL_OFFLINE=on: only loopback, IPC and the database.
        offline: profile.offline === 'on',
      });
    } catch (err) {
      if (err instanceof DesktopConfigError) desktopFatal(err.code, err.message);
      throw err;
    }
    await startDesktop(desktopTokenForScrubber());
    return;
  }

  // --- Phase B: env pre-check ------------------------------------------
  const missing = REQUIRED_ENV_VARS.filter((k) => !process.env[k] || process.env[k]!.trim() === '');

  if (missing.length > 0) {
    // Try to read the sentinel header without touching env.ts or db. This is
    // a DYNAMIC import so missing vars don't crash the ESM module graph
    // through transitive dependencies.
    const { sentinelExists, readSentinelHeader } = await import('./services/sentinel.service.js');
    let sentinelReadable = false;
    if (sentinelExists()) {
      try {
        readSentinelHeader();
        sentinelReadable = true;
      } catch {
        // Corrupt header — still counts as "this server was set up before"
        // for the purposes of the env-missing flow, so we let the UI show
        // whatever it can.
        sentinelReadable = true;
      }
    }

    const port = parseInt(process.env['PORT'] || '3001', 10);

    if (sentinelExists()) {
      const { createEnvMissingApp } = await import('./startup/env-missing-app.js');
      const app = createEnvMissingApp({ missingVars: [...missing], sentinelReadable });
      app.listen(port, () => {
        console.error(
          `[bootstrap] ENV_MISSING: ${missing.join(', ')}. Sentinel found — serving recovery diagnostic on port ${port}.`,
        );
      });
      return;
    }

    console.error(
      `[bootstrap] missing required environment variables and no sentinel to recover from: ${missing.join(', ')}.`,
    );
    console.error('[bootstrap] fix this by either:');
    console.error('[bootstrap]   a) re-running scripts/install.sh (generates fresh secrets in .env), or');
    console.error('[bootstrap]   b) adding these lines to your .env (generate 64-hex-char values with `openssl rand -hex 32`):');
    for (const key of missing) {
      if (key === 'DATABASE_URL') {
        console.error(`[bootstrap]        ${key}=postgresql://USER:PASS@HOST:5432/DB`);
      } else {
        console.error(`[bootstrap]        ${key}=<64 hex chars>`);
      }
    }
    process.exit(1);
  }

  // --- All required vars present: proceed to Phase A preflight ---------
  const { env } = await import('./config/env.js');
  const { runPreflight } = await import('./startup/preflight.js');
  const { createDiagnosticApp } = await import('./startup/diagnostic-app.js');

  const result = await runPreflight();

  if (result.status === 'blocked') {
    const app = createDiagnosticApp(result);
    app.listen(env.PORT, () => {
      console.error(
        `[bootstrap] installation is BLOCKED (${result.code}). ` +
          `Diagnostic server listening on port ${env.PORT}. ` +
          `Only /api/diagnostic/* is available until the issue is resolved.`,
      );
    });
    return;
  }

  // NOTE: the D6 boot-time license-token check was removed entirely
  // (v0.9.111). It predated the move away from per-install license
  // tokens, and the check's only real-world effect was failed
  // installs. Licensing terms are in LICENSE and NOTICE.md. Commercial-tier
  // enforcement, if it ever returns, gates features, not boot.
  await import('./index.js');
}

/**
 * Desktop startup (CL_MODE=desktop). No env-missing or diagnostic fallback
 * apps — those listen on every interface without auth. Any startup problem
 * becomes one JSON line on stderr and a non-zero exit (desktop/fatal.ts).
 */
async function startDesktop(token: string | null): Promise<void> {
  const { desktopFatal } = await import('./desktop/fatal.js');
  const { registerSecret, registerUrlPassword, registerEnvSecrets } = await import('./utils/secret-scrubber.js');
  registerSecret(token);
  // The workstation token (CL_LAN=1, U-289).
  registerSecret((await import('./desktop/profile.js')).desktopLanTokenForScrubber());
  registerSecret(process.env['JWT_SECRET']);
  registerSecret(process.env['ENCRYPTION_KEY']);
  registerSecret(process.env['PLAID_ENCRYPTION_KEY']);
  registerUrlPassword(process.env['DATABASE_URL']);
  // Any other credential-named variable (…_API_KEY, SMTP_PASS, …_TOKEN).
  registerEnvSecrets(process.env);
  // From here on every stdout/stderr chunk is scrubbed, and copied to
  // CL_LOG_FILE (rotated) when set.
  const { installLogTee } = await import('./desktop/log-tee.js');
  const { desktopProfile } = await import('./desktop/profile.js');
  installLogTee(desktopProfile());

  const missing = REQUIRED_ENV_VARS.filter((k) => !process.env[k] || process.env[k]!.trim() === '');
  if (missing.length > 0) {
    desktopFatal('ENV_MISSING', `missing required environment variables: ${missing.join(', ')}`);
  }

  // The host's Simple Mode policy (SIMPLE_MODE_POLICY, U-349): registered
  // before anything serves requests; an invalid value is fatal (exit 78).
  // Unset leaves whatever policy is registered (none: refuses nothing).
  {
    const { applySimpleModePolicyFromEnv } = await import('./desktop/simple-mode-policy-env.js');
    const { DesktopConfigError } = await import('./desktop/profile.js');
    try {
      applySimpleModePolicyFromEnv(process.env, true);
    } catch (err) {
      if (err instanceof DesktopConfigError) desktopFatal(err.code, err.message);
      throw err;
    }
  }

  // env.ts reports its own validation failure as a fatal line in desktop mode.
  await import('./config/env.js');
  const { runDesktopPreflight } = await import('./startup/preflight.js');
  const result = await runDesktopPreflight();
  if (result.status === 'blocked') {
    desktopFatal(result.code, result.details);
  }
  await import('./index.js');
}

main().catch(async (err) => {
  if (process.env['CL_MODE']?.trim().toLowerCase() === 'desktop') {
    const { desktopFatal } = await import('./desktop/fatal.js');
    desktopFatal('STARTUP_FAILED', err instanceof Error ? err.message : String(err), 1);
  }
  console.error('[bootstrap] fatal error during startup:', err);
  process.exit(1);
});
