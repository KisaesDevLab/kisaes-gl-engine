// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import { BUSINESS_TEMPLATES } from './coa-templates.js';
import {
  STANDARD_ACCOUNT_TAGS, normalizeAccountName, standardTagFor, standardTagsForTemplate,
  type StandardAccountTag,
} from './standard-account-tags.js';

describe('standard account tags', () => {
  it('matches by type and name, ignoring case, "&" and punctuation', () => {
    expect(standardTagFor('expense', 'Utilities')).toBe('utilities');
    expect(standardTagFor('expense', 'dues and subscriptions')).toBe('dues_subscriptions');
    expect(standardTagFor('expense', 'Bank Fees')).toBe('bank_service_charges');
    expect(standardTagFor('asset', 'Utilities')).toBeNull(); // wrong type
    expect(standardTagFor('expense', 'Utilities - Electric')).toBeNull(); // names are exact
    expect(normalizeAccountName('  Meals, Travel ')).toBe('meals travel');
  });

  it('tags fit in the column and every name is unique across tags', () => {
    const seen = new Map<string, string>();
    for (const [tag, def] of Object.entries(STANDARD_ACCOUNT_TAGS)) {
      expect(tag.length).toBeLessThanOrEqual(50);
      for (const n of def.names) {
        const key = `${def.accountType}|${normalizeAccountName(n)}`;
        expect(seen.get(key), `${n} is under ${seen.get(key)} and ${tag}`).toBeUndefined();
        seen.set(key, tag);
      }
    }
  });

  it('in every starter chart: each tag at most once, never on a system account, and every tag used', () => {
    const used = new Set<StandardAccountTag>();
    for (const [slug, rows] of Object.entries(BUSINESS_TEMPLATES)) {
      const counts = new Map<StandardAccountTag, number>();
      for (const r of rows) {
        const tag = standardTagFor(r.accountType, r.name);
        if (!tag) continue;
        expect(r.systemTag, `${slug}: ${r.name} is a system account`).toBeNull();
        expect(STANDARD_ACCOUNT_TAGS[tag].accountType).toBe(r.accountType);
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
        used.add(tag);
      }
      for (const [tag, c] of counts) expect(c, `${slug}: ${tag}`).toBe(1);
    }
    expect([...used].sort()).toEqual(Object.keys(STANDARD_ACCOUNT_TAGS).sort());
  });

  it('the general chart tags its everyday accounts', () => {
    const tags = standardTagsForTemplate(BUSINESS_TEMPLATES['general_business']!).filter(Boolean);
    expect(tags).toEqual(expect.arrayContaining(['utilities', 'office_supplies', 'advertising', 'bank_service_charges']));
    expect(tags.length).toBeGreaterThan(20);
  });

  it('gives a tag to the first row only, and none to a system account', () => {
    expect(standardTagsForTemplate([
      { accountType: 'expense', name: 'Bank Fees', systemTag: null },
      { accountType: 'expense', name: 'Bank Service Charges', systemTag: null },
      { accountType: 'expense', name: 'Utilities', systemTag: 'utilities' },
    ])).toEqual(['bank_service_charges', null, null]);
  });
});
