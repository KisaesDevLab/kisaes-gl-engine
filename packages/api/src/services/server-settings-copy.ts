// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The settings an operator typed into the server's .env file, copied into
// each system backup (which is encrypted with the backup passphrase) so a new
// server can be given the same ones. They are only ever SHOWN after a restore:
// a value for the old machine (an address, a path) can be wrong on a new one.
//
// The keys that protect stored data, and the database login, are not here:
// those are only in the recovery file, under the recovery key.

/** Never copied, with the reason. */
export const NOT_COPIED: Record<string, string> = {
  ENCRYPTION_KEY: 'recovery file', JWT_SECRET: 'recovery file', PLAID_ENCRYPTION_KEY: 'recovery file', DATABASE_URL: 'recovery file',
  POSTGRES_PASSWORD: 'belongs to the database of one server', REDIS_PASSWORD: 'belongs to the Redis of one server', REDIS_URL: 'contains it',
};

const NAMES = new Set([
  'ACCESS_CACHE_MS', 'ANTHROPIC_API_KEY', 'API_NODE_OPTIONS', 'BACKUP_ENCRYPTION_KEY', 'BACKUP_MAX_ATTACHMENT_BYTES', 'BACKUP_PART_MAX_MB',
  'BACKUP_VERIFY_INTERVAL_MS', 'BCRYPT_ROUNDS', 'COOKIE_PATH', 'COOKIE_SECURE', 'CORS_ORIGIN', 'DB_POOL_MAX', 'DOCUMENT_EXTRACTION_V1',
  'DROPBOX_APP_KEY', 'DROPBOX_APP_SECRET', 'FEED_NAME_CLEANER', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'LLM_MODEL', 'LOG_LEVEL',
  'MAX_FILE_SIZE_MB', 'MAX_SESSIONS_PER_USER', 'MCP_OAUTH_REDIRECT_ALLOWLIST', 'PORTAL_BASE_URL', 'PUBLIC_URL', 'STAFF_IP_ALLOWLIST_ENFORCED',
  'TAGS_SPLIT_LEVEL_V2', 'TAG_BUDGETS_V1', 'TRUST_PROXY', 'TS_AUTHKEY', 'TS_EXTRA_ARGS', 'TS_HOSTNAME', 'WEBAUTHN_RP_ID', 'WORKER_NODE_OPTIONS',
]);
const FAMILIES = /^(B2|CLOUDFLARE|CLOUDFLARED|EXTRACTION|GLM_OCR|HIBP|JWT_(ACCESS|REFRESH|ADMIN)|LICENSE|MICROSOFT|OCR|OLLAMA|OIDC|PDF_RENDER|PLAID|PORTAL|RATE_LIMIT|SHARE|SMS|SMTP|SSO|STATEMENT|STORAGE|STRIPE|TURNSTILE|VIBE_AI|VIBE_AUTH)_/;
const SECRET = /(KEY|SECRET|TOKEN|PASS|PASSWORD|AUTHKEY)$/;

const isSetting = (name: string) => !(name in NOT_COPIED) && (NAMES.has(name) || FAMILIES.test(name));

/** What to put into a backup: every setting that has a value here. */
export function collectServerSettings(from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(from).filter((e): e is [string, string] => !!e[1] && isSetting(e[0])).sort(([a], [b]) => a.localeCompare(b)));
}

export interface RestoredSetting {
  name: string;
  value: string;
  /** The value must be hidden until asked for. */
  secret: boolean;
  /** This server's own value is another one (false: it has none). */
  differs: boolean;
}

/** The settings of a backup that this server does not have, or has with another value. */
export function settingsToPutBack(copied: unknown, here: NodeJS.ProcessEnv = process.env): RestoredSetting[] {
  if (!copied || typeof copied !== 'object') return [];
  return Object.entries(copied as Record<string, unknown>)
    .filter((e): e is [string, string] => typeof e[1] === 'string' && isSetting(e[0]) && here[e[0]] !== e[1])
    .map(([name, value]) => ({ name, value, secret: SECRET.test(name), differs: !!here[name] }));
}
