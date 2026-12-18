// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// The account merge's JSON rewrites (account-merge-v1, U-31), without a database.

import { describe, it, expect } from 'vitest';
import { fsClientLayoutSchema } from '@kis-books/shared';
import { mergeCheckSettings, rewriteFsLayout, rewriteJson } from './account-merge-json.js';

// src sorts after tgt, the order in which a text replace kept the source's duplicate key (jsonb keeps the last).
const tgt = '11111111-1111-4111-8111-111111111111';
const src = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const other = '22222222-2222-4222-8222-222222222222';

describe('rewriteJson', () => {
  it('replaces values in any case, renames keys and names the target once in a list', () => {
    const v = { accountIds: [src.toUpperCase(), tgt, other], note: `from ${src}`, byAccount: { [src]: 1 }, n: 3 };
    expect(rewriteJson(v, src, tgt)).toEqual({ accountIds: [tgt, other], note: `from ${tgt}`, byAccount: { [tgt]: 1 }, n: 3 });
  });

  it('keeps the target\'s entry of an object keyed by account id', () => {
    expect(rewriteJson({ [tgt]: 'keep', [src]: 'drop' }, src, tgt)).toEqual({ [tgt]: 'keep' });
  });

  it('returns the same value when nothing names the source', () => {
    const v = { a: [other], b: { c: tgt } };
    expect(rewriteJson(v, src, tgt)).toBe(v);
  });
});

describe('mergeCheckSettings', () => {
  const layout = (name: string) => ({ format: 'voucher', name });

  it('keeps the higher next check number, the target\'s layout and other settings', () => {
    const cs = {
      nextCheckNumbers: { [tgt]: 1012, [src]: 2051, [other]: 7 },
      layouts: { [tgt]: layout('target'), [src]: layout('source') },
      defaultBankAccountId: src,
      printMicrLine: true,
    };
    expect(mergeCheckSettings(cs, src, tgt)).toEqual({
      nextCheckNumbers: { [tgt]: 2051, [other]: 7 },
      layouts: { [tgt]: layout('target') },
      defaultBankAccountId: tgt,
      printMicrLine: true,
    });
    const lower = { nextCheckNumbers: { [tgt]: 2051, [src]: 1012 } };
    expect(mergeCheckSettings(lower, src, tgt)).toEqual({ nextCheckNumbers: { [tgt]: 2051 } });
  });

  it('moves the source\'s number and layout when the target has none', () => {
    const cs = { nextCheckNumbers: { [src]: 501 }, layouts: { [src]: layout('source'), [tgt]: null } };
    expect(mergeCheckSettings(cs, src, tgt)).toEqual({ nextCheckNumbers: { [tgt]: 501 }, layouts: { [tgt]: layout('source') } });
  });
});

describe('rewriteFsLayout', () => {
  const statement = (body: unknown[], extra: Record<string, unknown> = {}) => ({
    version: 1,
    statements: [{ id: 'is', kind: 'income_statement', enabled: true, body, ...extra }],
    schedules: { enabled: false, dividerTitle: 'Schedules', numbering: 'numeric' },
  });

  it('a layout that places only the source: its refs become the target', () => {
    const v = statement([
      { type: 'account', id: 'sup', caption: 'Supplies', refs: [{ accountId: src }] },
      { type: 'account', id: 'rent', caption: 'Rent', refs: [{ accountId: other }] },
    ], { equity: { columnCaptions: { [src]: 'Old' } } });
    const r = rewriteFsLayout(v, src, tgt);
    expect(r).toMatchObject({ changed: true, kept: 0 });
    const parsed = fsClientLayoutSchema.parse(r.value);
    const body = parsed.statements[0]!.body as Array<{ id: string; refs?: Array<{ accountId?: string }> }>;
    expect(body.map((n) => n.refs)).toEqual([[{ accountId: tgt }], [{ accountId: other }]]);
    expect(parsed.statements[0]!.equity?.columnCaptions).toEqual({ [tgt]: 'Old' });
  });

  it('a layout that places both: source refs are dropped, a line left empty keeps its source ref', () => {
    const v = statement([
      { type: 'account', id: 'sup', caption: 'Supplies', refs: [{ accountId: tgt }, { accountId: src }] },
      { type: 'account', id: 'dup', caption: 'Supplies (dup)', refs: [{ accountId: src }] },
      { type: 'total', id: 'tot', caption: 'Total', terms: [{ nodeId: 'sup', sign: 1 }, { nodeId: 'dup', sign: 1 }] },
      {
        type: 'leadsheet', id: 'ls', ref: { leadsheetCode: 'A' }, display: 'detail',
        scheduleLines: [{ id: 'l1', caption: 'Mixed', accountRefs: [{ accountId: src }, { systemTag: 'ar' }] }],
      },
    ]);
    const r = rewriteFsLayout(v, src, tgt);
    expect(r).toMatchObject({ changed: true, kept: 1 });
    const parsed = fsClientLayoutSchema.parse(r.value);
    const body = parsed.statements[0]!.body as Array<Record<string, any>>;
    expect(body[0]!['refs']).toEqual([{ accountId: tgt }]);
    expect(body[1]!['refs']).toEqual([{ accountId: src }]);
    expect(body[3]!['scheduleLines'][0].accountRefs).toEqual([{ systemTag: 'ar' }]);
  });

  it('a layout that does not name the source is unchanged', () => {
    const v = statement([{ type: 'account', id: 'rent', caption: 'Rent', refs: [{ accountId: other }] }]);
    expect(rewriteFsLayout(v, src, tgt)).toEqual({ value: v, changed: false, kept: 0 });
  });
});
