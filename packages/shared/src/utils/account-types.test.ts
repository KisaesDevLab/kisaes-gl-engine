// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import { DETAIL_TYPES } from '../types/accounts.js';
import { formatDetailTypeLabel } from './account-types.js';

describe('formatDetailTypeLabel', () => {
  it('reads like a label, not a slug', () => {
    expect(formatDetailTypeLabel('rent_or_lease')).toBe('Rent or Lease');
    expect(formatDetailTypeLabel('meals_entertainment')).toBe('Meals & Entertainment');
    expect(formatDetailTypeLabel('legal_professional')).toBe('Legal & Professional Fees');
    expect(formatDetailTypeLabel('repairs_maintenance')).toBe('Repairs & Maintenance');
    expect(formatDetailTypeLabel('owners_equity')).toBe("Owner's Equity");
    expect(formatDetailTypeLabel('cost_of_goods_sold')).toBe('Cost of Goods Sold');
    expect(formatDetailTypeLabel('sales_of_product')).toBe('Sales of Product');
    expect(formatDetailTypeLabel('accounts_receivable')).toBe('Accounts Receivable');
  });

  it('keeps a leading short word capitalised, and falls back to Other', () => {
    expect(formatDetailTypeLabel('of_record')).toBe('Of Record');
    expect(formatDetailTypeLabel(null)).toBe('Other');
    expect(formatDetailTypeLabel('')).toBe('Other');
  });

  it('gives every built-in detail type a label with no underscores or lower-case first letter', () => {
    for (const slug of Object.values(DETAIL_TYPES).flat()) {
      const label = formatDetailTypeLabel(slug);
      expect(label).not.toContain('_');
      expect(label[0]).toBe(label[0]!.toUpperCase());
    }
  });
});
