// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import { mayLoad } from './pdf-render.js';

describe('what a printed page may load', () => {
  const cases: Array<[string, boolean, boolean, boolean]> = [
    // url, nothing, files, web
    ['about:blank', true, true, true],
    ['data:image/png;base64,AAAA', true, true, true],
    ['file:///usr/share/fonts/a.ttf', false, true, false],
    ['https://cdn.example/logo.png', false, false, true],
    ['http://169.254.169.254/latest/meta-data', false, false, false],
    ['http://metadata.google.internal/', false, false, false],
    ['http://[fe80::1]/', false, false, false],
    ['http://[fd00:ec2::254]/', false, false, false],
    ['ws://example.test/', false, false, false],
    ['not a url', false, false, false],
  ];
  it.each(cases)('%s', (url, nothing, files, web) => {
    expect([mayLoad(url, 'nothing'), mayLoad(url, 'files'), mayLoad(url, 'web')]).toEqual([nothing, files, web]);
  });
});
