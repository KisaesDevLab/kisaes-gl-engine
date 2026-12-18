// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// P35.1 review E-S1 (imports-review-fixes-v2): the stage route's raw `part`
// span. The chunk hash is over the exact bytes sent, so the span must be the
// value as written (whitespace, escapes and number spelling kept), found only
// at the top level, and refused when `part` appears twice.

import { describe, it, expect } from 'vitest';
import { topLevelValueSpan } from './import-stage-body.js';

const span = (text: string, key = 'part') => {
  const b = Buffer.from(text, 'utf8');
  const s = topLevelValueSpan(b, key);
  return s ? b.subarray(s.start, s.end).toString('utf8') : null;
};

describe('topLevelValueSpan', () => {
  it('returns the value exactly as written', () => {
    expect(span('{"seq":0,"sha256":"x","part":{"type":"lists","rows":[{}]}}')).toBe('{"type":"lists","rows":[{}]}');
    expect(span('{ "part" :  { "type" : "lists" , "rows" : [ { "a" : 1.0 } ] }  , "seq": 3 }')).toBe('{ "type" : "lists" , "rows" : [ { "a" : 1.0 } ] }');
    // Escapes and multi-byte text stay as sent; brackets and quotes inside strings do not end the value.
    expect(span('{"part":{"rows":[{"n":"\\u00e9 } ] \\" {"}],"type":"txns"}}')).toBe('{"rows":[{"n":"\\u00e9 } ] \\" {"}],"type":"txns"}');
    expect(span('{"part":{"rows":[{"n":"Café ☕"}]}}')).toBe('{"rows":[{"n":"Café ☕"}]}');
    expect(span('{"seq":1,"part":[1,2]}')).toBe('[1,2]');
    expect(span('{"seq":12,"part":"x"}', 'seq')).toBe('12');
  });

  it('finds the key only at the top level, decoded', () => {
    expect(span('{"seq":0,"x":{"part":{"a":1}}}')).toBeNull();
    expect(span('{"\\u0070art":{"a":1}}')).toBe('{"a":1}');
  });

  it('is null for a missing or repeated part and for text that is not one object', () => {
    expect(span('{"seq":0}')).toBeNull();
    expect(span('{"part":{"a":1},"part":{"a":2}}')).toBeNull();
    expect(span('{"part":{"a":1},"\\u0070art":{"a":1}}')).toBeNull();
    expect(span('[{"part":1}]')).toBeNull();
    expect(span('{"part":{"a":1}')).toBeNull();
    expect(span('{"part":{"a":"1}}')).toBeNull();
    expect(span('{"part" {"a":1}}')).toBeNull();
    expect(span('')).toBeNull();
    expect(span('{}')).toBeNull();
  });
});
