// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Rotate the at-rest credential-encryption key (PLAID_ENCRYPTION_KEY).
 *
 * PLAID_ENCRYPTION_KEY wraps every secret the appliance stores: Plaid
 * access tokens + client creds, Twilio/TextLink SMS creds, TOTP secrets and
 * recovery codes, AI provider keys, Stripe keys, firm-integration creds,
 * portal 1099 TINs, storage-provider OAuth tokens/secrets, remote-backup
 * config, the scheduled-backup passphrase, and check-signature image files.
 * Ciphertexts live in three places, and this script covers all three:
 *
 *   1. text/varchar columns (any name — not just *_encrypted; e.g. the
 *      system_settings row `backup_scheduled_passphrase`),
 *   2. json/jsonb columns whose blobs embed ciphertext strings
 *      (system_settings.value JSON configs, storage_providers.config —
 *      including camelCase keys like `secretAccessKey`/`applicationKey`),
 *   3. `*.enc` files under $UPLOAD_DIR/signatures (encryptBuffer()).
 *
 * Detection is FORMAT + AUTHENTICATION based, not name based: a value is a
 * candidate when it matches iv:tag:ciphertext (base64, 12-byte iv, 16-byte
 * tag), and it is only ever rewritten when AES-256-GCM authentication
 * succeeds under the OLD key. GCM makes false positives cryptographically
 * impossible, so scanning every column is safe. Values that already open
 * under the NEW key are left alone (idempotent re-runs); values that open
 * under neither are reported and never modified.
 *
 * Usage (run with the api + worker STOPPED so nothing writes mid-rotation;
 * the script itself refuses to run when it can see the api's advisory
 * heartbeat unless --i-know-the-api-is-running is passed):
 *
 *   OLD_PLAID_ENCRYPTION_KEY=<old> PLAID_ENCRYPTION_KEY=<new> \
 *     npx tsx src/scripts/rotate-encryption-keys.ts            # dry run
 *   ... same env ...                                --apply    # write
 *
 * The NEW key is taken from PLAID_ENCRYPTION_KEY (so utils/encryption.ts
 * encrypt() produces new-key ciphertext); the OLD key from
 * OLD_PLAID_ENCRYPTION_KEY. All DB writes happen in ONE transaction; files
 * are rewritten atomically (each) before it. Re-running after a partial
 * failure is safe (already-current values are skipped). Signature FILES are
 * rewritten before the DB transaction so a crash can never leave the DB on
 * the new key while .env still holds the old one.
 *
 * ENCRYPTION_KEY (the sentinel/installation key) is rotated separately by
 * the operator runbook (change .env, move /data/.sentinel aside so preflight
 * regenerates it, then refresh the recovery file) — it holds no DB data.
 */

import { sql } from 'drizzle-orm';
import { db, pool } from '../db/index.js';
import { CredentialWalker, deriveStorageKey } from '../services/credential-walker.js';

const APPLY = process.argv.includes('--apply');
const FORCE = process.argv.includes('--i-know-the-api-is-running');
const RUN_TS = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

const oldRaw = process.env['OLD_PLAID_ENCRYPTION_KEY'];
const newRaw = process.env['PLAID_ENCRYPTION_KEY'];
if (!oldRaw || !newRaw) {
  console.error('Set OLD_PLAID_ENCRYPTION_KEY (current key) and PLAID_ENCRYPTION_KEY (new key).');
  process.exit(2);
}
if (newRaw.length < 32) { console.error('New key must be ≥32 chars (use 64 hex chars).'); process.exit(2); }
const OLD = deriveStorageKey(oldRaw);
const NEW = deriveStorageKey(newRaw);
if (OLD.equals(NEW)) { console.error('Old and new keys are identical — nothing to do.'); process.exit(2); }


async function apiLooksAlive(): Promise<boolean> {
  // Worker heartbeats + api sessions are the cheapest liveness proxies we
  // can read from SQL alone; pg_stat_activity is the authoritative one.
  const res = await db.execute(sql`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND application_name NOT ILIKE '%psql%' AND state IS NOT NULL
      AND backend_type = 'client backend'
  `);
  const n = (res.rows[0] as { n: number } | undefined)?.n ?? 0;
  // The api + worker keep pools of ~10-20 idle connections each; a lone
  // script sees only itself (0 others) or a psql session.
  return n > 2;
}

async function main(): Promise<void> {
  console.log(`[rotate] mode=${APPLY ? 'APPLY' : 'DRY-RUN'} old=${oldRaw!.slice(0, 4)}… new=${newRaw!.slice(0, 4)}…`);
  if (APPLY && !FORCE && (await apiLooksAlive())) {
    console.error('[rotate] Other DB clients are connected (api/worker running?). Stop them first: `docker compose stop api worker`, or pass --i-know-the-api-is-running.');
    process.exit(3);
  }

  const walker = new CredentialWalker(OLD, NEW, APPLY);
  const { perSite, totals, unreadableSamples } = walker.report;
  // Files FIRST: each is rewritten atomically and a re-run skips the done ones.
  // Before the single DB transaction, the only possible partial state after a
  // crash is "some files already on the new key": the DB is still entirely on
  // the old key, so the api keeps working on it and a re-run finishes the job.
  // The old ciphertext stays beside each file in case the re-run uses yet
  // another new key.
  walker.signatureFiles(process.env['UPLOAD_DIR'] || '/data/uploads', `pre-rotation-${RUN_TS}`);

  await db.transaction(async (tx) => {
    await walker.database(tx);
    if (!APPLY) {
      // Nothing was written, but roll back explicitly for clarity.
      throw new Error('__DRY_RUN_ROLLBACK__');
    }
    console.log('[rotate] DB transaction committing…');
  }).catch((err: Error) => { if (err.message !== '__DRY_RUN_ROLLBACK__') throw err; });

  // ── Report ───────────────────────────────────────────────────────────
  console.log('\nsite                                          rotate  current  unreadable');
  for (const [site, c] of Object.entries(perSite).sort()) {
    console.log(`${site.padEnd(45)} ${String(c.rotate).padStart(6)}  ${String(c.current).padStart(7)}  ${String(c.unreadable).padStart(10)}`);
  }
  console.log(`${'TOTAL'.padEnd(45)} ${String(totals.rotate).padStart(6)}  ${String(totals.current).padStart(7)}  ${String(totals.unreadable).padStart(10)}`);
  if (unreadableSamples.length) {
    console.log('\nUnreadable under BOTH keys (left untouched — inspect before deleting):');
    for (const s of unreadableSamples) console.log('  ' + s);
  }
  console.log(APPLY
    ? '\n[rotate] APPLIED. Now set PLAID_ENCRYPTION_KEY=<new> in .env and start api + worker; then Admin → Security → refresh the recovery file.'
    : '\n[rotate] DRY RUN — nothing written. Re-run with --apply to rotate.');
}

main()
  .then(async () => { await pool.end(); process.exit(0); })
  .catch(async (err) => { console.error('[rotate] FAILED — nothing partially applied inside the DB transaction:', err?.message ?? err); try { await pool.end(); } catch { /* ignore */ } process.exit(1); });
