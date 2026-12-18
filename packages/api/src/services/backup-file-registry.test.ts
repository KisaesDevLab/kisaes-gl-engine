// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import { encodeFileEntryId, decodeFileEntryId, encodeUploadEntryId, decodeUploadEntryId } from './backup-file-registry.js';

describe('file entry ids', () => {
  it('round-trips encode → decode', () => {
    const id = encodeFileEntryId('portal_receipts', 'row-123', 'storage_key');
    expect(decodeFileEntryId(id)).toEqual({ table: 'portal_receipts', column: 'storage_key', rowId: 'row-123' });
  });

  it('treats bare uuids as legacy attachment ids', () => {
    expect(decodeFileEntryId(crypto.randomUUID())).toBeNull();
  });

  it('rejects malformed prefixed ids', () => {
    expect(decodeFileEntryId('f:only-one-part')).toBeNull();
    expect(decodeFileEntryId('f:t:c:')).toBeNull();
  });

  it('keeps rowIds containing separators intact', () => {
    const decoded = decodeFileEntryId(encodeFileEntryId('t', 'a:b:c', 'col'));
    expect(decoded).toEqual({ table: 't', column: 'col', rowId: 'a:b:c' });
  });
});

describe('upload entry ids', () => {
  it('round-trips any name', () => {
    for (const rel of ['logos/a.png', 'a b/é:ü.dat']) expect(decodeUploadEntryId(encodeUploadEntryId(rel))).toBe(rel);
  });

  it('refuses paths that leave the folder or touch working files', () => {
    for (const rel of ['../x', 'a/../../x', '/etc/passwd', 'a//b', '.restore-pending/x', 'a\\b', '', 'a\0b']) {
      expect(decodeUploadEntryId(encodeUploadEntryId(rel))).toBeNull();
    }
  });

  it('is not mistaken for a row entry, nor the other way round', () => {
    expect(decodeFileEntryId(encodeUploadEntryId('a/b'))).toBeNull();
    expect(decodeUploadEntryId(encodeFileEntryId('t', 'r', 'c'))).toBeNull();
  });
});
