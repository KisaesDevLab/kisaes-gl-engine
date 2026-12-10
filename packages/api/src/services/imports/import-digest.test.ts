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
  importDigestCanonical, importDigestCanonicalV2, importDigestCanonicalV3, importDigestAmount, importDigestQty, importDigestKeySet, compareUtf8, type ImportDigestTxn,
} from '@kis-books/shared';
import { controlDates, fiscalYearEnd } from './import-tieout-v2.service.js';

const golden = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../shared/fixtures/import-digest-golden.json', import.meta.url)), 'utf8')) as {
  cases: Array<{ name: string; txn: ImportDigestTxn; canonical: string; sha256: string }>;
  casesV2: Array<{ name: string; txn: ImportDigestTxn; canonical: string; sha256: string }>;
  casesV3: Array<{ name: string; txn: ImportDigestTxn; canonical: string; sha256: string }>;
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

  it('version 2 (U-315): matches every casesV2 vector; version 1 of the same lines ignores item and quantity', () => {
    expect(golden.casesV2.length).toBeGreaterThanOrEqual(6);
    for (const c of golden.casesV2) {
      const canonical = importDigestCanonicalV2(c.txn);
      expect(canonical, c.name).toBe(c.canonical);
      expect(crypto.createHash('sha256').update(canonical, 'utf8').digest('hex'), c.name).toBe(c.sha256);
      // Version 1 of the same transaction is version 1's form: its own prefix, no item or quantity fields.
      const v1 = importDigestCanonical(c.txn);
      expect(v1.startsWith('v1|'), c.name).toBe(true);
      if (!c.txn.voided) expect(v1, c.name).not.toBe(`v1${canonical.slice(2)}`);
    }
  });

  it('version 3 (U-331): matches every casesV3 vector; it is version 2 of the same lines with the prefix v3', () => {
    expect(golden.casesV3.length).toBeGreaterThanOrEqual(4);
    // The purchase-line name rule: the vendor-named line, a job kept, a customer payee's own line, an item receipt.
    expect(golden.casesV3.filter((c) => c.name.startsWith('rule: v3 ')).length).toBe(3);
    for (const c of golden.casesV3) {
      const canonical = importDigestCanonicalV3(c.txn);
      expect(canonical, c.name).toBe(c.canonical);
      expect(crypto.createHash('sha256').update(canonical, 'utf8').digest('hex'), c.name).toBe(c.sha256);
      expect(canonical, c.name).toBe(`v3${importDigestCanonicalV2(c.txn).slice(2)}`);
    }
  });

  it('version 2 quantities are trim_scale: no trailing zeros, sign as posted, "" for none', () => {
    expect(['2.0000', '-0.5000', '0.0000', '-0', '0012.3400', '7', '.25'].map(importDigestQty)).toEqual(['2', '-0.5', '0', '0', '12.34', '7', '0.25']);
    expect([null, undefined].map(importDigestQty)).toEqual(['', '']);
    expect(() => importDigestQty('1e3')).toThrow();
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
