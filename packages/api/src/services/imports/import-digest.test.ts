// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-309 (imports-tieout-v2): the digest's canonical form is pinned by the golden
// vectors ClientLedger's cl-qbd unit test reads too; the books side (SQL) is
// checked against the same serializer in imports-tieout-v2.routes.test.ts.

import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  importDigestCanonical, importDigestAmount, importDigestKeySet, compareUtf8, type ImportDigestTxn,
} from '@kis-books/shared';
import { controlDates, fiscalYearEnd } from './import-tieout-v2.service.js';

const golden = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../shared/fixtures/import-digest-golden.json', import.meta.url)), 'utf8')) as {
  cases: Array<{ name: string; txn: ImportDigestTxn; canonical: string; sha256: string }>;
};

describe('import digest canonical form (U-309)', () => {
  it('matches every golden vector, canonical string and SHA-256', () => {
    expect(golden.cases.length).toBeGreaterThanOrEqual(10);
    // P35.1 review E-S8: a case per engine rule (A/R and A/P name fill, reconciled only on bank and card lines, Other Names, amounts).
    expect(golden.cases.filter((c) => c.name.startsWith('rule: ')).length).toBe(5);
    for (const c of golden.cases) {
      const canonical = importDigestCanonical(c.txn);
      expect(canonical, c.name).toBe(c.canonical);
      expect(crypto.createHash('sha256').update(canonical, 'utf8').digest('hex'), c.name).toBe(c.sha256);
    }
  });

  it('formats amounts exactly: two places for cents, never rounded, zero is no line', () => {
    expect(['106', '-100.0000', '-0.5', '0012.30', '+7', '1.005'].map(importDigestAmount)).toEqual(['106.00', '-100.00', '-0.50', '12.30', '7.00', '1.005']);
    expect(['0', '-0.00', '0.0000'].map(importDigestAmount)).toEqual([null, null, null]);
    expect(() => importDigestAmount('1e3')).toThrow();
  });

  it('key sets are distinct ids by UTF-8 bytes, escaped, "+"-joined', () => {
    expect(importDigestKeySet(['b', 'a', 'b'])).toBe('a+b');
    expect(importDigestKeySet(['X+1', 'X%2'])).toBe('X%252+X%2B1');
    expect(importDigestKeySet([])).toBe('');
    // UTF-16 order would put U+1F600 (a surrogate pair) before U+FF5E.
    expect(['\u{1F600}', '～'].sort(compareUtf8)).toEqual(['～', '\u{1F600}']);
  });

  it('control dates: each fiscal year-end from the first date, then the last date', () => {
    expect(controlDates('2022-01-02', '2024-06-30', 1)).toEqual([
      { asOf: '2022-12-31', fiscalYearEnd: true }, { asOf: '2023-12-31', fiscalYearEnd: true }, { asOf: '2024-06-30', fiscalYearEnd: false },
    ]);
    expect(controlDates('2023-08-15', '2024-06-30', 7)).toEqual([
      { asOf: '2024-06-30', fiscalYearEnd: true },
    ]);
    expect(controlDates('2023-03-01', '2024-03-01', 4).map((d) => d.asOf)).toEqual(['2023-03-31', '2024-03-01']);
    expect([fiscalYearEnd('2024-02-10', 3), fiscalYearEnd('2024-03-01', 3), fiscalYearEnd('2023-12-31', 1)]).toEqual(['2024-02-29', '2025-02-28', '2023-12-31']);
  });
});
