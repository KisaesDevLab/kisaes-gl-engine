// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A11 security review 2 SF2: the strict duplicate-key scanner.

import { describe, it, expect } from 'vitest';
import { scanJsonKeys } from './json-dup-keys.js';

describe('scanJsonKeys', () => {
  it.each([
    ['{"a":1,"a":2}', 'dup_key'],
    ['{"lines":[{"debit":"1.00","credit":null,"debit":"9.00"}]}', 'dup_key'],
    ['{"x":{"y":{"z":1,"z":2}}}', 'dup_key'],
    ['{"a\\"b":1,"a\\u0022b":2}', 'dup_key'],
    ['{"a":1,"\\u0061":2}', 'dup_key'],
    ['{"a\\\\":1,"b":{"a\\\\":2}}', 'ok'],
    ['{"lines":[{"a":1},{"a":2}],"a":3}', 'ok'],
    ['{}', 'ok'],
    [' { "a" : [ 1 , -2.5e+3 , true , false , null , "s\\n" , { } , [ ] ] } ', 'ok'],
    ['[1,2]', 'not_object'],
    ['"x"', 'not_object'],
    ['null', 'not_object'],
    ['{"a":1', 'invalid'],
    ['{"a":1}x', 'invalid'],
    ['{"a":01}', 'invalid'],
    ['{"a":1,}', 'invalid'],
    ['{"a":"\\x"}', 'invalid'],
    ['{"a":"\u0001"}', 'invalid'],
    ['{a:1}', 'invalid'],
    ['', 'invalid'],
  ] as const)('%s -> %s', (text, want) => {
    expect(scanJsonKeys(text)).toBe(want);
    // Agrees with JSON.parse on validity.
    let parses = true;
    try { JSON.parse(text); } catch { parses = false; }
    expect(parses).toBe(want !== 'invalid');
  });

  it('scans a 256 KB body and a deeply nested one quickly', () => {
    const lines = Array.from({ length: 2600 }, (_, i) => `{"accountId":"a${i}","debit":"1.00","memo":"line \\"${i}\\" \\u00e9"}`);
    const big = `{"lines":[${lines.join(',')}],"memo":"${'m'.repeat(256 * 1024 - lines.join(',').length)}"}`;
    expect(big.length).toBeGreaterThanOrEqual(256 * 1024);
    let t = performance.now();
    expect(scanJsonKeys(big)).toBe('ok');
    expect(scanJsonKeys(big.replace('"memo":"mmm', '"lines":"mmm'))).toBe('dup_key');
    expect(performance.now() - t).toBeLessThan(1000);
    const deep = `${'{"a":['.repeat(40_000)}1${']}'.repeat(40_000)}`;
    t = performance.now();
    expect(scanJsonKeys(deep)).toBe('ok');
    expect(performance.now() - t).toBeLessThan(1000);
  });
});
