// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Human-presentation helpers shared by check handlers. Every finding
// payload carries three reviewer-facing fields the drawer renders
// prominently:
//   summary    — the record under review ("2026-07-06 · Starbucks · $14.52")
//   reason     — why the check flagged it
//   suggestion — what an experienced accountant would do next
// Ids stay in the payload for deep links but are presented separately.

/** "$1,234.56" — tolerant of string numerics from SQL. */
export function money(v: unknown): string {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  if (!Number.isFinite(n)) return String(v ?? '—');
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/** Join the non-empty parts with " · ". */
export function summaryLine(...parts: Array<string | null | undefined>): string {
  return parts.filter((p) => p != null && String(p).trim() !== '').join(' · ');
}

// Transaction types in words for a summary: "Journal entry", not "journal_entry".
const TXN_TYPE_LABELS: Record<string, string> = {
  journal_entry: 'Journal entry', aje: 'Adjusting entry', invoice: 'Invoice', bill: 'Bill',
  bill_payment: 'Bill payment', customer_payment: 'Customer payment', cash_sale: 'Cash sale',
  credit_memo: 'Credit memo', vendor_credit: 'Vendor credit', expense: 'Expense', check: 'Check',
  deposit: 'Deposit', transfer: 'Transfer', refund: 'Refund', estimate: 'Estimate',
};

/** "journal_entry" -> "Journal entry"; an unknown code has its underscores turned to spaces. */
export function txnTypeLabel(t: string | null | undefined): string {
  if (!t) return '';
  const known = TXN_TYPE_LABELS[t];
  if (known) return known;
  const words = t.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
