// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import { containsMatchText, matchScore, MATCH_FLOOR, trigrams } from './fuzzy-match.js';

describe('fuzzy match', () => {
  it('builds pg_trgm-style trigrams', () => {
    expect([...trigrams('Cat')].sort()).toEqual(['  c', ' ca', 'at ', 'cat'].sort());
  });

  it('scores an exact name or account number 100%', () => {
    expect(matchScore('utilities', 'Utilities')).toBe(1);
    expect(matchScore(' Utilities ', 'UTILITIES')).toBe(1);
    expect(matchScore('62600', 'Utilities', '62600')).toBe(1);
  });

  it('ranks the close name above the longer one, and both above an unrelated one', () => {
    const exactish = matchScore('Utilities', 'Utilities Expense');
    const longer = matchScore('Utilities', 'Utilities - Electric and Gas Service');
    const other = matchScore('Utilities', 'Office Supplies');
    expect(exactish).toBeGreaterThan(longer);
    expect(longer).toBeGreaterThan(other);
    expect(exactish).toBeLessThan(1);
    expect(other).toBeLessThan(MATCH_FLOOR);
  });

  it('tolerates a spelling difference: "Utility" finds "Utilities"', () => {
    expect(matchScore('Utility', 'Utilities')).toBeGreaterThanOrEqual(MATCH_FLOOR);
    expect(containsMatchText('Utility', 'Utilities')).toBe(false);
  });

  it('handles text under three characters', () => {
    expect(matchScore('ut', 'Utilities')).toBeGreaterThan(0);
    expect(containsMatchText('ut', 'Utilities')).toBe(true);
    expect(matchScore('', 'Utilities')).toBe(0);
  });

  it('reads punctuation as spaces', () => {
    expect(containsMatchText('city power', 'City Power & Light')).toBe(true);
    expect(matchScore('City Power', 'City-Power & Light')).toBeGreaterThan(0.5);
    // Trigrams ignore word order, as pg_trgm does.
    expect(matchScore('Power City', 'City Power')).toBeGreaterThan(0.9);
  });
});
