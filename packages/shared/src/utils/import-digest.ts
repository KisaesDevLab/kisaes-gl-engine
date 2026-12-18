// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The per-transaction digest of an imported package (U-309, imports-tieout-v2).
 *
 * The importing client computes it from its source books and stages it as a
 * `digest` control (key = the source transaction id, sha256 = the digest); the
 * engine computes the same form over what posted (in SQL, translated to source
 * ids through the external id map) and compares. This module is the reference
 * serializer; packages/shared/fixtures/import-digest-golden.json pins it.
 *
 * canonical = "v1|" txnId "|" txnType "|" date "|" number "|" state "|" lines
 *
 * - txnId, txnType: the source transaction id and type (QuickBooks TxnID and
 *   TxnType; the staged row's sourceId and origType).
 * - date: YYYY-MM-DD. number: the document number as given ("" when none).
 * - state: "V" for a void, "P" otherwise.
 * - lines: every line with a nonzero amount (zero lines are left out; a void
 *   has none), each "account,name,class,amount,reconciled", sorted by the
 *   UTF-8 bytes of the whole line string, joined by ";" ("" when none).
 * - account, name, class: a KEY SET, the source ids of every source record
 *   that became the same engine record (merged accounts, a customer with its
 *   jobs, same-named records), sorted by their UTF-8 bytes, each escaped, joined
 *   by "+"; "" when the line has none. A line on an inventory asset account is
 *   keyed by the set of every inventory asset account's source id (they post
 *   to one history account).
 * - name, as the engine posts it (P35.1 review E-S8): a line's own name; a
 *   line on Accounts Receivable or Accounts Payable (an account with that
 *   system role) with no name of its own takes the transaction's header name
 *   (customer or vendor), since the engine posts every A/R and A/P line with
 *   its contact; an Other Name (employee, etc.: no contact in the engine) is
 *   no name (""), on any line.
 * - amount: debit − credit, "-" for negative, no "+", no grouping, "0" before
 *   the point. Exactly two decimal places when it is a whole number of cents
 *   ("106.00", "-0.50"); below a cent, every significant place and no
 *   trailing zero, never rounded ("1.005", "0.0001"). (Posted amounts are whole
 *   cents today; the rule keeps both sides equal if one is not.) importDigestAmount.
 * - reconciled: "1" only when the line is on a bank or credit card account
 *   and the source reconciled it (it posts into the account's opening
 *   reconciliation); "0" otherwise: a cleared-only line, and a line the source
 *   marked reconciled on any other kind of account (it arrives uncleared).
 * - escaping of every free field (ids, type, number): "%" -> "%25", "|" ->
 *   "%7C", ";" -> "%3B", "," -> "%2C", "+" -> "%2B" ("%" first). Nothing else
 *   changes: no trimming, no case folding, no Unicode normalization.
 *
 * digest = lowercase hex SHA-256 of the canonical string's UTF-8 bytes.
 *
 * The serializer takes lines with these rules already applied (the name filled,
 * reconciled only where it can be); the golden cases named "rule: ..." show
 * each rule's result.
 *
 * Version 2 (U-315, imports-digest-v2; importDigestCanonicalV2) adds each
 * line's item and quantity as posted; everything else is version 1's:
 *
 * canonical = "v2|" txnId "|" txnType "|" date "|" number "|" state "|" lines
 *
 * - lines: each "account,name,class,item,qty,amount,reconciled", sorted and
 *   joined as in version 1 (zero amounts left out).
 * - item: the KEY SET of the item the engine posted on the line: the source
 *   ids of every source item that became that engine item; "" when the line
 *   has none. The engine keeps an item where the history import keeps it: any
 *   item with an account, but an inventory part only on a form line (no
 *   lineRole) of a document type that moves stock (invoice, sales receipt,
 *   bill, vendor credit, expense...), never on a journal entry.
 * - qty: the posted quantity (only a line with an item has one), its trailing
 *   zeros and point removed (PostgreSQL trim_scale: "2.0000" -> "2",
 *   "-0.5000" -> "-0.5", "0" -> "0"), with its sign as posted; "" when none.
 *   importDigestQty.
 *
 * Version 3 (U-331, imports-digest-v3; importDigestCanonicalV3) is version 2's
 * line format with the prefix "v3|", and one more name rule the engine applies
 * when it posts a version 3 batch:
 *
 * - name, purchase lines: on a bill (an item receipt too), vendor credit,
 *   check or card charge (expense), or card credit (a deposit into a credit
 *   card account), a line that is not on Accounts Receivable or Accounts
 *   Payable and whose own name is the transaction's header name (the same
 *   source id, compared before any merge: a job of that customer is another
 *   id and is kept) posts with no name (""). So the vendor is never repeated
 *   as the line's customer; a check to a customer loses that customer on its
 *   own lines the same way. Journal entries and sales documents are unchanged.
 *
 * A batch says which version it compares (digestVersion, absent = 1); the
 * golden file's casesV2 and casesV3 pin versions 2 and 3.
 */

export const IMPORT_DIGEST_VERSION = 'v1';
export const IMPORT_DIGEST_VERSION_2 = 'v2';
export const IMPORT_DIGEST_VERSION_3 = 'v3';

export interface ImportDigestLine {
  /** Key sets: the source ids (unsorted, unescaped; duplicates ignored). */
  account: readonly string[];
  name: readonly string[];
  tag: readonly string[];
  /** Version 2 only: the posted item's key set (absent or [] = none). */
  item?: readonly string[];
  /** Version 2 only: the posted quantity as a decimal string (absent or null = none). */
  qty?: string | null;
  /** debit − credit, a decimal string. */
  amount: string;
  reconciled: boolean;
}

export interface ImportDigestTxn {
  sourceId: string;
  sourceType: string;
  date: string;
  number: string | null;
  voided: boolean;
  lines: readonly ImportDigestLine[];
}

/** Escapes a free field for the canonical form. */
export function importDigestEscape(s: string): string {
  return s.replace(/%/g, '%25').replace(/\|/g, '%7C').replace(/;/g, '%3B').replace(/,/g, '%2C').replace(/\+/g, '%2B');
}

const utf8 = new TextEncoder();

/** Compares two strings by their UTF-8 bytes (Rust's str ordering; PostgreSQL COLLATE "C"). */
export function compareUtf8(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

/** A key set: distinct source ids, by UTF-8 bytes, escaped, "+"-joined. */
export function importDigestKeySet(ids: readonly string[]): string {
  return [...new Set(ids)].sort(compareUtf8).map(importDigestEscape).join('+');
}

/**
 * An exact decimal string as the canonical form writes it: two places when it
 * is a whole number of cents, else every significant place; null for zero.
 */
export function importDigestAmount(amount: string): string | null {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(amount.trim());
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new Error('Not a decimal amount.');
  const int = (m[2] ?? '').replace(/^0+/, '') || '0';
  let frac = (m[3] ?? '').replace(/0+$/, '');
  if (int === '0' && frac === '') return null;
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${m[1] === '-' ? '-' : ''}${int}.${frac}`;
}

/** The canonical string of one transaction (see the module comment). */
export function importDigestCanonical(t: ImportDigestTxn): string {
  const lines: string[] = [];
  for (const l of t.lines) {
    const amount = importDigestAmount(l.amount);
    if (amount === null) continue;
    lines.push([importDigestKeySet(l.account), importDigestKeySet(l.name), importDigestKeySet(l.tag), amount, l.reconciled ? '1' : '0'].join(','));
  }
  lines.sort(compareUtf8);
  return [
    IMPORT_DIGEST_VERSION, importDigestEscape(t.sourceId), importDigestEscape(t.sourceType), t.date,
    importDigestEscape(t.number ?? ''), t.voided ? 'V' : 'P', t.voided ? '' : lines.join(';'),
  ].join('|');
}

/**
 * A posted quantity as version 2 writes it: PostgreSQL trim_scale (no trailing zeros, no point without decimals, "0"
 * before the point, "-" for negative, never rounded); "" for none.
 */
export function importDigestQty(qty: string | null | undefined): string {
  if (qty === null || qty === undefined) return '';
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(qty.trim());
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new Error('Not a decimal quantity.');
  const int = (m[2] ?? '').replace(/^0+/, '') || '0';
  const frac = (m[3] ?? '').replace(/0+$/, '');
  const zero = int === '0' && frac === '';
  return `${m[1] === '-' && !zero ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

/** The version 2 canonical string of one transaction (see the module comment). */
export function importDigestCanonicalV2(t: ImportDigestTxn): string {
  return linesV2(IMPORT_DIGEST_VERSION_2, t);
}

/**
 * The version 3 canonical string of one transaction: version 2's form with the prefix "v3|". Its lines come with the
 * purchase-line name rule already applied (see the module comment).
 */
export function importDigestCanonicalV3(t: ImportDigestTxn): string {
  return linesV2(IMPORT_DIGEST_VERSION_3, t);
}

function linesV2(prefix: string, t: ImportDigestTxn): string {
  const lines: string[] = [];
  for (const l of t.lines) {
    const amount = importDigestAmount(l.amount);
    if (amount === null) continue;
    lines.push([
      importDigestKeySet(l.account), importDigestKeySet(l.name), importDigestKeySet(l.tag), importDigestKeySet(l.item ?? []),
      importDigestQty(l.qty), amount, l.reconciled ? '1' : '0',
    ].join(','));
  }
  lines.sort(compareUtf8);
  return [
    prefix, importDigestEscape(t.sourceId), importDigestEscape(t.sourceType), t.date,
    importDigestEscape(t.number ?? ''), t.voided ? 'V' : 'P', t.voided ? '' : lines.join(';'),
  ].join('|');
}
