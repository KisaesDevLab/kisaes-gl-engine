// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { isDesktop } from '../desktop/profile.js';

/**
 * Remembers, for a few seconds, the permission and company-access lookups
 * that every API request repeats (a page load sends many requests at once).
 *
 * What a change can lag by: nothing in the process that makes it, because
 * every writer calls clearAccessCache(). Another process, or a change made
 * directly in the database, is seen after at most ACCESS_CACHE_MS (default
 * 5000, at most 60000, 0 = off).
 *
 * Deliberately NOT remembered, so always immediate: whether the user is active,
 * must change the password or is a super admin, single sign-on sign-outs,
 * which accounts are marked sensitive, and Simple Mode. Off on desktop,
 * where the database is local and a company's files can be swapped.
 */

const MAX_ENTRIES = 5000;
const MAX_TTL_MS = 60_000;

function ttlMs(): number {
  if (isDesktop()) return 0;
  const raw = process.env['ACCESS_CACHE_MS'];
  if (raw === undefined || raw.trim() === '') return 5000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_TTL_MS) : 5000;
}

const entries = new Map<string, { value: unknown; expiresAt: number }>();
// Lookups in progress, so requests arriving together share one.
const running = new Map<string, Promise<unknown>>();
let generation = 0;

/** The value for `key`, from memory or `load`. Errors are never remembered. */
export function cachedAccess<T>(key: string, load: () => Promise<T>): Promise<T> {
  const ttl = ttlMs();
  if (ttl === 0) return load();
  const hit = entries.get(key);
  if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.value as T);
  const joined = running.get(key);
  if (joined) return joined as Promise<T>;

  // A lookup that was already running when something changed may hold the old
  // answer: the requests waiting for it use it, but it is not kept, and
  // later requests start their own.
  const startedIn = generation;
  const expiresAt = Date.now() + ttl; // counted from before the read
  const lookup = load()
    .then((value) => {
      if (generation === startedIn) {
        if (entries.size >= MAX_ENTRIES) entries.clear();
        entries.set(key, { value, expiresAt });
      }
      return value;
    })
    .finally(() => { if (running.get(key) === lookup) running.delete(key); });
  running.set(key, lookup);
  return lookup;
}

/** Call after any change to permissions, permission templates, company exclusions or companies is saved. */
export function clearAccessCache(): void {
  generation += 1;
  entries.clear();
  running.clear();
}
