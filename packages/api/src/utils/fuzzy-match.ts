// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Fuzzy text match for global-rule account and vendor matching.
//
// Trigrams as PostgreSQL's pg_trgm makes them (lower-cased, each word of
// letters and digits padded with two spaces before and one after), computed
// here so no database extension is needed. A score blends two views:
//   - similarity: shared trigrams over all trigrams of both texts, which
//     favours a name that is close in full ("Utilities" vs "Utilities");
//   - coverage: the share of the typed text's trigrams found in the name,
//     which keeps a name that contains the text high ("Utilities – Electric").
// An exact name or account number scores 1. Spelling slips still score
// ("Utility" against "Utilities"), unlike a plain substring test.

export function normalizeMatchText(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const word of normalizeMatchText(s).split(' ')) {
    if (!word) continue;
    const padded = `  ${word} `;
    for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  }
  return out;
}

/** Score in [0, 1] of `name` (and, for accounts, `number`) against the typed `text`. */
export function matchScore(text: string, name: string, number?: string | null): number {
  const t = normalizeMatchText(text);
  if (!t) return 0;
  if (t === normalizeMatchText(name)) return 1;
  if (number && t === normalizeMatchText(number)) return 1;
  const a = trigrams(t);
  const b = trigrams(name);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const g of a) if (b.has(g)) shared++;
  const similarity = shared / (a.size + b.size - shared);
  const coverage = shared / a.size;
  return Math.min(0.99, (similarity + coverage) / 2);
}

/** A literal hit: the name (or number) contains the typed text. Always listed, whatever its score. */
export function containsMatchText(text: string, name: string, number?: string | null): boolean {
  const t = normalizeMatchText(text);
  if (!t) return false;
  return normalizeMatchText(name).includes(t) || (!!number && normalizeMatchText(number).includes(t));
}

/** Scores below this are not offered, unless the name contains the text. */
export const MATCH_FLOOR = 0.3;
