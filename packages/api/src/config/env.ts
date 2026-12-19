// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { z } from 'zod';
import { desktopFatal } from '../desktop/fatal.js';

export const envSchema = z.object({
  // Require the postgres(ql):// scheme explicitly. z.string().url() accepts
  // any valid URL (including http://), so a typo in the .env file would
  // pass validation and fail later with an opaque driver error.
  DATABASE_URL: z.string().url().refine(
    (v) => /^postgres(ql)?:\/\//i.test(v),
    { message: 'DATABASE_URL must start with postgres:// or postgresql://' },
  ),
  // Required whenever something actually uses Redis: the BullMQ queue
  // backend (the server default), the Redis rate-limit store, or screen
  // share. Desktop mode (CL_MODE=desktop) uses QUEUE_BACKEND=pgboss (or
  // none) and refuses the other two, so it never needs it. Enforced in superRefine
  // below so the server appliance still fails fast when it is missing.
  REDIS_URL: z.string().url().refine(
    (v) => /^rediss?:\/\//i.test(v),
    { message: 'REDIS_URL must start with redis:// or rediss://' },
  ).optional(),
  // Background job backend. `bullmq` (default) is today's Redis-backed
  // queue. `pgboss` is a durable Postgres-only queue (desktop default; no
  // Redis). `none` makes every enqueue fail fast so producers use their
  // in-process fallback (api-only installs). See docs/DESKTOP.md.
  QUEUE_BACKEND: z.enum(['bullmq', 'pgboss', 'none']).default('bullmq'),
  // How often each pg-boss consumer looks for new jobs when idle, in seconds
  // (pg-boss minimum 0.5). A job enqueued in this process wakes its local
  // consumer at once, so a longer poll only delays jobs enqueued by another
  // process. Default 2 (the server, where the API enqueues and the worker
  // container consumes); the desktop app passes a longer value (U-345).
  QUEUE_POLL_SECONDS: z.coerce.number().min(0.5).max(300).default(2),
  // Most connections the main database pool opens. Default 20; the desktop
  // app sets a smaller cap, because each PostgreSQL connection is its own
  // process holding memory (U-345).
  DB_POOL_MAX: z.coerce.number().int().min(2).max(200).default(20),
  // '1' when a separate worker process runs the scheduled jobs it shares
  // with the API (backups, recurring, backup verify, tunnel alerts, doc
  // requests, AI retention): the API then leaves them to it, so a backup
  // never runs beside user requests and PDF renders. Default '0': the API
  // runs them too, for single-container installs with no worker. Server
  // mode only.
  SCHEDULERS_IN_WORKER: z.enum(['0', '1']).optional().default('0'),
  // How long a request waits for a main-pool connection before it fails with
  // 503 DB_BUSY, in ms (U-345b). 0 = wait without limit. Unset: 30000 in
  // desktop mode, where the pool is small; no limit on a server (unchanged).
  DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).optional(),
  // Source commit of this build, reported on /health. Optional; set by the
  // image/bundle build. Unset = null on /health.
  ENGINE_COMMIT: z.string().trim().max(80).optional(),
  JWT_SECRET: z.string().min(20, 'JWT_SECRET must be at least 20 characters for security'),
  JWT_ACCESS_EXPIRY: z.string().default('15m'),
  // Concurrent sign-ins per user; the oldest is ended beyond it (U-290: the desktop LAN host sets 6).
  MAX_SESSIONS_PER_USER: z.coerce.number().int().min(1).max(100).default(3),
  JWT_REFRESH_EXPIRY: z.string().default('7d'),
  // CLOUDFLARE_TUNNEL_PLAN Phase 3 — idle timeout on admin routes.
  // requireSuperAdmin() rejects tokens older than this. Default 30m
  // means a super-admin who walks away from the appliance will need
  // to re-login before the admin-panel accepts their next click.
  // Normal staff access tokens are governed by JWT_ACCESS_EXPIRY and
  // are automatically refreshed via the refresh cookie; this is an
  // additional, tighter bound that applies only to the admin scope.
  JWT_ADMIN_MAX_AGE: z.string().default('30m'),
  // Absolute cap on how long after the ORIGINAL sign-in a session may keep
  // using super-admin surfaces, regardless of refreshes. JWT_ADMIN_MAX_AGE
  // bounds a single access token's age (an idle-ish check); this bounds
  // the whole chain (JWT auth_time carried through refresh/switch).
  JWT_ADMIN_ABSOLUTE_MAX_AGE: z.string().default('12h'),
  ENCRYPTION_KEY: z.string().min(32, 'ENCRYPTION_KEY must be at least 32 hex characters (16 bytes) — the setup wizard generates a 64-char hex value by default'),
  // PLAID_ENCRYPTION_KEY is used by utils/encryption.ts to wrap Plaid,
  // Stripe, OAuth refresh tokens, TFA secrets, and any other data we
  // store encrypted. Validated here so the app fails at boot — not on
  // first encrypt() call — if the operator forgets to set it.
  PLAID_ENCRYPTION_KEY: z.string().min(32, 'PLAID_ENCRYPTION_KEY must be at least 32 chars (64 hex chars); generate one with crypto.randomBytes(32).toString("hex")'),
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  CORS_ORIGIN: z
    .string()
    .default('http://localhost:5173')
    // Refuse the combination of credentials:true with a wildcard origin.
    // Express allows it, modern browsers reject it, but the intent is so
    // clearly misconfigured that we'd rather fail startup than have the
    // app run with a confused CORS policy.
    .refine((v) => v !== '*', {
      message: 'CORS_ORIGIN must not be "*" because the app sends credentials.',
    }),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().default('noreply@example.com'),
  UPLOAD_DIR: z.string().default('/data/uploads'),
  MAX_FILE_SIZE_MB: z.coerce.number().default(10),
  // System-level file-storage override (deploy-time). When set, takes
  // precedence over the DB-backed admin setting (Admin > System > File
  // Storage) for tenants that haven't configured their own provider.
  // 'b2' requires the four B2_* companion vars below; if incomplete,
  // resolution falls back to the DB setting. S3-compatible targets are
  // configured through the admin UI (no env form).
  STORAGE_SYSTEM_PROVIDER: z.enum(['local', 'b2']).optional(),
  // Backblaze B2 (S3-compatible) credentials for the env override.
  // Endpoint is the full https URL, e.g. https://s3.us-west-004.backblazeb2.com
  B2_ENDPOINT: z.string().optional(),
  B2_BUCKET: z.string().optional(),
  B2_KEY_ID: z.string().optional(),
  B2_APPLICATION_KEY: z.string().optional(),
  // Optional; derived from the endpoint when unset.
  B2_REGION: z.string().optional(),
  B2_PREFIX: z.string().optional(),
  BCRYPT_ROUNDS: z.coerce.number().default(12),
  TAILSCALE_SOCKET_PATH: z.string().default('/var/run/tailscale/tailscaled.sock'),
  TS_HOSTNAME: z.string().optional(),
  // ADR 0XX feature flag. When on, the ledger service treats
  // journal_lines.tag_id as the authoritative tag source and mirrors
  // the derived set into transaction_tags for legacy read paths. When
  // off (the default during rollout states 1–3), tag_id is written when
  // the caller supplies it but transaction_tags remains authoritative
  // and untouched by the ledger writes.
  TAGS_SPLIT_LEVEL_V2: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1')
    .default('false'),
  // ADR 0XW feature flag. Gates tag-scoped Budget vs. Actuals behavior.
  // Now on by default (the feature is complete and tested); set
  // TAG_BUDGETS_V1=false to fall back to company-wide actuals that ignore
  // a budget's tag scope. When off, tag_id is still written on budget rows
  // by the service layer but report endpoints ignore the scope.
  TAG_BUDGETS_V1: z
    .string()
    .optional()
    .transform((v) => v !== 'false' && v !== '0')
    .default('true'),
  // Portal account-linking layer. When on:
  //   - createContact probes portal_identities by email and auto-links
  //     the new portal_contacts row when a match exists.
  //   - Set-password mints/binds an identity and the password-login path
  //     authenticates against portal_identities.password_hash for
  //     linked contacts (legacy portal_passwords still serves unlinked
  //     contacts).
  //   - GET /portal/auth/linked-contacts and POST /portal/auth/switch
  //     are exposed; the PortalFirmSwitcher renders when the session
  //     carries an identity_id with >1 linked contact.
  // When off, all of the above short-circuit — schema columns exist but
  // are never populated. Default off so the migration can ship images
  // before the feature is enabled per appliance.
  // Default ON since 2026-09-24. One person who works with two of the
  // firm's clients should sign in once and switch between them, not keep
  // two sets of links straight. Set PORTAL_IDENTITY_LINKING_V1=false to
  // turn it off. Linking still only happens where an identity exists: on
  // contact create when the email already has one, and when a client sets
  // a password (portal_identities requires a password hash), so nothing
  // is linked behind a client's back.
  // Fails CLOSED on anything that reads as off: the previous transform
  // (v !== 'false' && v !== '0') enabled the feature for 'FALSE', 'off',
  // 'no' and an empty string, so an operator who thought they had switched
  // it off had not.
  PORTAL_IDENTITY_LINKING_V1: z
    .string()
    .optional()
    .transform((v) => !/^(false|0|off|no|disabled)$/i.test((v ?? 'true').trim()))
    .default('true'),
  // CLOUDFLARE_TUNNEL_PLAN Phase 6 — staff IP allowlist. "1" enforces.
  STAFF_IP_ALLOWLIST_ENFORCED: z.enum(['0', '1']).optional().default('0'),
  // CLOUDFLARE_TUNNEL_PLAN Phase 7 — Stripe webhook IP allowlist. "1" enforces.
  STRIPE_WEBHOOK_IP_ALLOWLIST_ENFORCED: z.enum(['0', '1']).optional().default('0'),
  // CLOUDFLARE_TUNNEL_PLAN Phase 4 — opt-in Redis-backed rate limit store.
  RATE_LIMIT_REDIS: z.enum(['0', '1']).optional().default('0'),
  // Ollama tuning (self-hosted AI). keep_alive controls how long Ollama
  // keeps the model resident after a request — longer = warm model = no
  // multi-second reload between bursts (e.g. batch categorization), at the
  // cost of holding the model in RAM. Default 30m; set "0" to unload
  // immediately or "-1" to keep loaded indefinitely.
  OLLAMA_KEEP_ALIVE: z.string().default('30m'),
  // MIG-2 — Vibe AI Router dual-mode. "router" sends every AI feature (except
  // the pinned-local extraction pipeline and GLM-OCR) through the appliance's
  // Vibe AI Router: task classes + router policy pick the model; the admin AI
  // provider credentials, fallback chains, and budget become inert. Requires
  // both URL and token (validated below) and never silently falls back.
  VIBE_AI_MODE: z.enum(['direct', 'router']).optional().default('direct'),
  VIBE_AI_ROUTER_URL: z.string().optional(),
  VIBE_AI_TOKEN: z.string().optional(),
  // Optional context-window override (num_ctx) for Ollama requests. Unset
  // = use the model's default. Raise it when the Chart-of-Accounts +
  // vendor + tag lists in a categorization prompt would otherwise be
  // silently truncated; note a larger context costs more memory.
  OLLAMA_NUM_CTX: z.coerce.number().int().positive().optional(),
  // CLOUDFLARE_TUNNEL_PLAN Phase 1 — disable HIBP breach lookup (tests/offline).
  HIBP_DISABLED: z.enum(['0', '1']).optional().default('0'),
  // Configurable HIBP client timeout (ms). Slow networks may need >3000.
  HIBP_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
  // Cloudflare Tunnel — optional values come in via admin UI / DB; env
  // overrides cover the headless install case. Both keys are opaque
  // strings; the literal value "disabled" skips Turnstile verification
  // (dev + test only).
  TURNSTILE_SITE_KEY: z.string().optional(),
  TURNSTILE_SECRET_KEY: z.string().optional(),
  // cloudflared sidecar metrics endpoint for status.service. Default
  // matches the compose sidecar (--metrics 0.0.0.0:2000).
  CLOUDFLARED_METRICS_URL: z.string().url().optional(),
  // Minutes the tunnel may stay down before alert.service emits an
  // audit entry. Default 2 minutes.
  CLOUDFLARED_ALERT_THRESHOLD_MS: z.coerce.number().int().positive().default(2 * 60_000),
  // Opt-in: super-admin audit when rate-limit Redis silently fails.
  // When RATE_LIMIT_REDIS=1 but the store can't connect, the app
  // degrades to per-container in-memory counters. Flag defaults to "1"
  // (alert is on) so operators discover the degradation; flip to "0"
  // only if audit noise becomes a problem.
  RATE_LIMIT_REDIS_ALERT: z.enum(['0', '1']).optional().default('1'),
  // Trust-proxy setting — consumed in app.ts. Supports boolean, numeric
  // hop count, or comma-separated CIDR list; default (unset) is
  // "loopback" per Express semantics. Validated as a string so the
  // richer parser in app.ts can interpret it.
  TRUST_PROXY: z.string().optional(),
  // Scheduler observability — structured log level for pino logger.
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  // Backup-verification scheduler cadence. Default 30 days; operators
  // on regulated deployments may tighten.
  BACKUP_VERIFY_INTERVAL_MS: z.coerce.number().int().positive().default(30 * 24 * 60 * 60_000),
  // Version stamp baked into the image by CI (Dockerfile ARG VERSION).
  // Falls back to "dev" for local `docker compose build` and "unknown"
  // when the var is unset entirely (running via tsx from source).
  // Consumed by updates.service to tell operators what they're running.
  VIBE_MYBOOKS_VERSION: z.string().optional(),
  // vibe-distribution-plan §Vibe MyBooks env table.
  //
  // PUBLIC_URL is the canonical externally-visible URL of this app —
  // used to mint absolute links in emails / OAuth redirects / WebAuthn
  // origins. Single-app default points at the dev SPA; multi-app sets
  // it to e.g. https://vibe.local/mybooks. Does NOT need a trailing
  // slash; consumers add one if they need it.
  //
  // refine() restricts to http(s) — z.string().url() also accepts
  // file:// / ftp:// / chrome-extension:// which would produce
  // unusable absolute links if pasted into the env by mistake.
  PUBLIC_URL: z
    .string()
    .url()
    .refine((v) => /^https?:\/\//i.test(v), {
      message: 'PUBLIC_URL must use http:// or https://',
    })
    .default('http://localhost:5173'),
  // MCP connectors (OAuth). Web redirect URIs a client that registers
  // itself (POST /oauth/register) may use, comma-separated, exact match.
  // Whoever holds a client's redirect URI receives the user's sign-in code,
  // so only addresses of connector services you trust belong here. Loopback
  // redirects (mcp-remote, Claude Code on the user's own machine) are always
  // allowed and need no entry. Default: Claude's connector callback.
  MCP_OAUTH_REDIRECT_ALLOWLIST: z.string().default('https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback'),
  // COOKIE_PATH narrows the Path attribute on every cookie this app
  // sets. Default '/' matches single-app mode. Multi-app mode sets
  // it to '/mybooks' so cookies don't leak into sibling apps on the
  // same origin (vibe-distribution-plan §multi-app cookie isolation).
  // Consumers append per-cookie sub-paths (e.g. '/api/v1/auth' for
  // the refresh cookie) after this prefix.
  COOKIE_PATH: z
    .string()
    .default('/')
    .transform((v) => (v === '' ? '/' : v))
    // Strip trailing slash so consumers can always concat with a
    // leading-slash sub-path without producing '//api/v1/auth'.
    .transform((v) => (v.length > 1 && v.endsWith('/') ? v.slice(0, -1) : v))
    // Reject anything that wouldn't form a valid Path attribute. Catches
    // typo'd `mybooks` (no leading slash — silently produces a relative
    // cookie path the browser drops) and pathological values containing
    // cookie-attribute separators (`;`), spaces, or non-ASCII. Allow
    // forward-slashes, alphanumerics, dash, underscore, dot.
    .refine((v) => /^\/[A-Za-z0-9_\-./]*$/.test(v), {
      message:
        'COOKIE_PATH must be an absolute path starting with "/" containing only [A-Za-z0-9_-./] (e.g. "/" or "/mybooks").',
    }),
  // COOKIE_SECURE toggles the Secure attribute. Defaults to NODE_ENV
  // production for backward compat with the old refresh-cookie code,
  // but the env var lets multi-app mode force Secure on regardless of
  // NODE_ENV (the front door is always HTTPS in multi-app, even when
  // NODE_ENV=development on the host).
  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return undefined;
      return v === 'true' || v === '1';
    }),
  // WEBAUTHN_RP_ID is the Relying Party identifier for passkeys.
  // Optional — falls back to URL(PUBLIC_URL).hostname, then 'localhost'.
  // Must match the host the browser is on at registration / sign-in
  // time, or the WebAuthn API will refuse the credential.
  WEBAUTHN_RP_ID: z.string().optional(),
  // The D6 boot-time license-token check was removed (v0.9.111) —
  // the gate only produced failed installs; licensing terms are in
  // LICENSE and NOTICE.md. Any LICENSE_* / DISABLE_LICENSE_CHECK
  // values still present in operator .env files are simply ignored
  // (unknown keys are stripped by this schema).
  // vibe-mybooks-compatibility-addendum §3.4. Standalone keeps
  // auto-migrate on (default) so the existing first-boot story is
  // unchanged. Appliance mode sets MIGRATIONS_AUTO=false and runs
  // migrations as an explicit one-shot container before starting the
  // server, so a failed migration is visible in the appliance's
  // operator UI rather than silently restarting the api container.
  // When false: server refuses to start if pending migrations are
  // detected (operator must run `npm run migrate` first).
  MIGRATIONS_AUTO: z
    .string()
    .optional()
    .default('true')
    .transform((v) => {
      const lower = v.toLowerCase();
      return lower !== 'false' && lower !== '0' && lower !== 'no' && lower !== 'off';
    }),
  // vibe-mybooks-compatibility-addendum §3.6. When true (default),
  // /health includes a `workers` sub-check that fails if no worker
  // heartbeat has landed in Redis within the last 30s. Set to false
  // for deployments that intentionally run only the api container
  // (bare-bones single-tenant installs) so the missing heartbeat
  // doesn't degrade the health probe.
  EXPECT_WORKER: z
    .string()
    .optional()
    .default('true')
    .transform((v) => {
      const lower = v.toLowerCase();
      return lower !== 'false' && lower !== '0' && lower !== 'no' && lower !== 'off';
    }),
  // ── Local document-extraction module (Qwen3.5 vision via Ollama) ──
  // Per-appliance gate for the document-extraction surface. Follows the
  // env-flag pattern of PORTAL_IDENTITY_LINKING_V1 / TAGS_SPLIT_LEVEL_V2
  // rather than tenant_feature_flags: that table is coupled to the
  // Practice sidebar (migration 0065 seed rows + App.tsx route guards),
  // and this is a backend module with no sidebar surface. Default off so
  // images can ship before the feature is enabled on an appliance.
  DOCUMENT_EXTRACTION_V1: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1')
    .default('false'),
  // STATEMENT_CHECK_PAYEE_V1 — read payee names from check-image thumbnails
  // on bank-statement PDFs (self-hosted vision only), correlate them to the
  // "CHECK ####" transactions, and stamp the payee so reports show the real
  // vendor. Gates the per-page rasterization + the `checks[]` extraction in
  // the statement parser and the match/attach in the importer. Default ON —
  // this is now the standard self-hosted statement path (per-page
  // rasterization also fixes whole-buffer PDF parsing); set to 'false' to
  // fall back to the previous single-call behavior.
  STATEMENT_CHECK_PAYEE_V1: z
    .string()
    .optional()
    .transform((v) => v === 'false' || v === '0' ? false : true)
    .default('true'),
  // Rasterization DPI for PDF→PNG page rendering (poppler `pdftoppm -r`).
  // 200 balances legibility for the vision model against image-prefill
  // cost; dense multi-column statements may warrant 300.
  EXTRACTION_RENDER_DPI: z.coerce.number().int().positive().default(200),
  // Render pages in grayscale (`pdftoppm -gray`). Smaller images / faster
  // prefill; default false keeps colour cues (e.g. red debit amounts).
  EXTRACTION_RENDER_GRAYSCALE: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1')
    .default('false'),
  // Default model for self-hosted IMAGE OCR (receipts, bills, statements +
  // checks, document classification) when the admin leaves the OCR model
  // blank. MiniCPM-V 4.5 is a dedicated vision/OCR model — far better at
  // small artifacts like check thumbnails than the general thinking model.
  // Only applied on self-hosted providers; cloud OCR keeps its own model.
  OCR_VISION_MODEL: z.string().default('minicpm-v4.5:latest'),
  // Local fallback model for image OCR: if the primary (OCR_VISION_MODEL,
  // MiniCPM-V) fails or returns unparseable output, the vision call retries
  // on this model — also on the self-hosted endpoint — before any cloud
  // fallback. See ai-vision-fallback.completeVisionWithFallback.
  OCR_FALLBACK_MODEL: z.string().default('qwen3.5:35b-a3b'),
  // Ollama model tag, passed as the openai_compat model override. Lets an
  // operator swap to qwen3.5:35b-a3b or another vision model without a code
  // change. Defaults to MiniCPM-V 4.5 (the dedicated OCR model).
  EXTRACTION_MODEL_TAG: z.string().default('minicpm-v4.5:latest'),
  // Route the extraction vision call through Ollama's NATIVE /api/chat
  // instead of the OpenAI-compatible /v1. Native is required for thinking
  // models (Qwen3.5): /v1 returns empty `content` (reasoning is split out),
  // and only native exposes num_ctx / keep_alive / think. Default on — the
  // default model tag is an Ollama model. Set false for llama.cpp/vLLM
  // backends behind the openai_compat base URL.
  EXTRACTION_OLLAMA_NATIVE: z.string().optional().transform((v) => v !== 'false' && v !== '0').default('true'),
  // Thinking for extraction. On (default) helps the model reason about
  // dense statement tables (column/row alignment) at a latency cost; set
  // 'off' to roughly halve per-page latency. Only effective on the native
  // endpoint (above).
  EXTRACTION_THINKING: z.enum(['on', 'off']).default('on'),
  // Output-token cap per page (num_predict) for the doc-extract pipeline. 4096
  // truncates dense statement pages (100+ transactions) mid-JSON; 8192 gives
  // headroom. (The whole-statement Stage-2 extraction uses its own larger cap —
  // see STATEMENT_STAGE2_MAX_TOKENS in ai-statement-parser.)
  EXTRACTION_MAX_TOKENS: z.coerce.number().int().positive().default(8192),
  // Context window (num_ctx) for the extraction call — must fit a full-page
  // image's vision tokens + prompt + output, or the model can't see the
  // whole page. Native endpoint only.
  EXTRACTION_NUM_CTX: z.coerce.number().int().positive().default(8192),
  // Page/row confidence floor. At or below this, the whole document is
  // routed to the review queue instead of auto-posting — the CPA-critical
  // human-in-the-loop gate.
  EXTRACTION_CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.85),
  // Max concurrent vision calls in the extract worker. 35B-A3B is fast but
  // image prefill is heavy — start conservative (1–2) and tune per box.
  EXTRACTION_EXTRACT_CONCURRENCY: z.coerce.number().int().positive().default(2),
  // Max concurrent statement parses in the worker. Each is a multi-page OCR +
  // an LLM call, so keep it low to avoid hammering the OCR/LLM engine.
  STATEMENT_PARSE_CONCURRENCY: z.coerce.number().int().positive().default(2),
  // Max concurrent Bill Capture extractions in the worker. GLM-OCR is a
  // single-slot engine on most appliances, so default to one at a time.
  BILL_CAPTURE_CONCURRENCY: z.coerce.number().int().positive().default(1),
  // ── GLM-OCR engine (statement-import redesign) ──────────────────────────
  // GLM-OCR runs on its OWN llama.cpp llama-server (OpenAI-compatible chat
  // API), separate from the main Ollama/openai_compat endpoint. These env
  // values are the fallback when the ai_config row leaves a GLM-OCR field
  // blank; the admin UI overrides them per-appliance. Base URL empty by
  // default — the statement pipeline only uses GLM-OCR when it's configured
  // (and ai_config.glmOcrEnabled is on).
  GLM_OCR_BASE_URL: z.string().default(''),
  GLM_OCR_MODEL: z.string().default('glm-ocr'),
  // "OCR:" is the recommended transcription cue; "Table Recognition:" forces
  // structured markdown tables (better for pure tabular statements).
  GLM_OCR_PROMPT: z.string().default('OCR:'),
  // 120s gives ~2× headroom over GLM-OCR's published CPU inference time
  // (40–60s/page). Operators on GPU can drop this to ~30000.
  GLM_OCR_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  GLM_OCR_CONCURRENCY: z.coerce.number().int().positive().default(2),
  // Force the OCR path even when a text layer is present — useful when a
  // text-layer PDF has corrupt/garbled glyph mappings and OCR reads cleaner.
  STATEMENT_FORCE_OCR: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1')
    .default('false'),
  // ── Peer screen share (rrweb DOM mirroring) ─────────────────────────────
  // Server master switch for screen sharing and Live Help. Unset: on when
  // REDIS_URL is set (the relay needs Redis), off otherwise; a firm admin's
  // Help switch is what shows Get help to clients. 'false' turns it off for
  // every firm (desktop mode always does). See docs/screen-share.md.
  SHARE_ENABLED: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? undefined : v === 'true' || v === '1')),
  // Who may view whom. `any` (default) permits cross-firm viewing subject to
  // per-viewer approval + the D5 second confirmation; `tenant` restricts to
  // the sharer's own tenant; `tenant_and_linked` additionally admits users
  // holding a tenancy in the sharer's tenant via user_tenant_access.
  SHARE_SCOPE: z.enum(['tenant', 'tenant_and_linked', 'any']).default('any'),
  SHARE_TTL_MINUTES: z.coerce.number().int().positive().default(60),
  // The idle timeout is the primary exposure bound (the TTL is a backstop).
  SHARE_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(90),
  SHARE_APPROVAL_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  SHARE_MAX_VIEWERS_PER_SESSION: z.coerce.number().int().positive().default(5),
  SHARE_MAX_CONCURRENT_PER_TENANT: z.coerce.number().int().positive().default(10),
  SHARE_MAX_BYTES_PER_SESSION: z.coerce.number().int().positive().default(52_428_800),
  SHARE_AUDIT_RETENTION_DAYS: z.coerce.number().int().positive().default(1095),
}).superRefine((v, ctx) => {
  if (v.REDIS_URL) return;
  const needs: string[] = [];
  if (v.QUEUE_BACKEND === 'bullmq') needs.push('QUEUE_BACKEND=bullmq');
  if (v.RATE_LIMIT_REDIS === '1') needs.push('RATE_LIMIT_REDIS=1');
  if (v.SHARE_ENABLED) needs.push('SHARE_ENABLED');
  if (needs.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['REDIS_URL'],
      message: `Required (needed by ${needs.join(', ')})`,
    });
  }
});

const resolvedEnvSchema = envSchema.transform((v) => ({
  ...v,
  SHARE_ENABLED: v.SHARE_ENABLED ?? !!v.REDIS_URL,
  // The older code-and-approve share (start a share, read out a code,
  // approve each viewer) stays reachable only where an operator set
  // SHARE_ENABLED=true; turning sharing on by default for Live Help must
  // not open that API on every install with Redis.
  SHARE_CODE_FLOW: v.SHARE_ENABLED === true,
}));

export type Env = z.infer<typeof resolvedEnvSchema>;

/** Parse an environment without exiting — exported for tests. */
export function parseEnv(input: NodeJS.ProcessEnv) {
  return resolvedEnvSchema.safeParse(input);
}

function loadEnv(): Env {
  // QA-R2 L3 — ALLOWED_ORIGIN alias. The appliance manifest declares
  // CORS_ORIGIN with `aliases: [ALLOWED_ORIGIN]`, but the appliance's
  // template engine may not honor manifest aliases. If the operator
  // (or an older appliance integration) writes the value as
  // ALLOWED_ORIGIN, accept it as a fallback so the app doesn't
  // silently fall through to the localhost default. Explicit
  // CORS_ORIGIN always wins.
  if (!process.env['CORS_ORIGIN'] && process.env['ALLOWED_ORIGIN']) {
    process.env['CORS_ORIGIN'] = process.env['ALLOWED_ORIGIN'];
  }

  const result = resolvedEnvSchema.safeParse(process.env);
  if (!result.success) {
    if (process.env['CL_MODE']?.trim().toLowerCase() === 'desktop') {
      // Field names and messages only — never values.
      const fields = Object.entries(result.error.flatten().fieldErrors)
        .map(([k, msgs]) => `${k}: ${(msgs ?? []).join('; ')}`)
        .join(', ');
      desktopFatal('ENV_INVALID', `Invalid environment variables: ${fields}`);
    }
    console.error('Invalid environment variables:', result.error.flatten().fieldErrors);
    process.exit(1);
  }
  // MIG-2: refuse to boot on a half-configured router mode — limping to
  // request time fails every AI feature with a worse message.
  if (
    result.data.VIBE_AI_MODE === 'router' &&
    (!result.data.VIBE_AI_ROUTER_URL || !result.data.VIBE_AI_TOKEN)
  ) {
    console.error(
      'VIBE_AI_MODE=router requires both VIBE_AI_ROUTER_URL and VIBE_AI_TOKEN ' +
        '(the appliance mints the token during "vibe enable"), or set VIBE_AI_MODE=direct.',
    );
    process.exit(1);
  }
  return result.data;
}

export const env = loadEnv();
