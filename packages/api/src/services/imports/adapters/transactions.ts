// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Spreadsheet documents (U-268, imports-transactions-v1): kind
// `transactions`, the Generic multi-line layout. One row is one line; rows with
// the same group_id are one document (an invoice, a bill or a journal entry).
//
// Columns (header row, any order, case-insensitive):
//   group_id, type (invoice | bill | journal_entry), date, number, name,
//   due_date, memo, line_account, line_item, line_description, line_amount,
//   line_debit, line_credit, line_tag
//
// - The header cells (type, date, number, name, due_date, memo) may repeat on
//   every row of a group or be blank after the first; two different values in
//   one group are IMPORT_MIXED_GROUP {field}.
// - Invoice and bill lines take line_amount (signed, exact; blank is
//   IMPORT_AMOUNT_INVALID). Journal entry lines take line_debit / line_credit,
//   or a signed line_amount (positive = debit); a zero line is dropped; the
//   entry must balance exactly (IMPORT_UNBALANCED).
// - Amounts are exact Decimals (U-260): spreadsheet number cells are read as
//   their raw value; more than 4 places, exponents and the like are refused.
//   Invoice lines carry at most 2 places (an invoice is computed to the cent).
// - Names, accounts, items and tags are matched at upload (validateAgainstDb)
//   and again at commit (IMPORT_UNKNOWN_REF {field}); nothing is created.
// - No sales tax (Q-P31i).
//
// U-351 (imports-transactions-cash-v1): three cash kinds, one row per line, each
// with a bank_account column (a header field: the account paid from or deposited
// to; a transfer's from-account):
//   check (aliases expense, card charge, card_charge, withdrawal): line_account,
//     line_amount; number = the check number (digits; from a bank account the
//     payee name is then required); a check from a card account is a card
//     charge, its number the reference.
//   deposit: line_account, line_amount; name = received from (optional).
//   transfer: ONE row; line_account = the to-account; memo only.
// Every cash line is above zero (IMPORT_AMOUNT_NOT_POSITIVE) in whole cents, with an
// account and no item. bank_account on another kind is IMPORT_FIELD_NOT_ALLOWED.

import type { CanonicalTxnDocument, CanonicalTxnLine, ImportValidationError, TxnDocType } from '@kis-books/shared';
import { readGrid, toIsoDate } from './generic.js';
import { importAmountError, importAmountText, isImportAmount, parseImportAmount, Decimal } from '../import-amount.js';

/** The column names, in the canonical order (the Generic template's header row). */
export const TXN_COLUMNS = [
  'group_id', 'type', 'date', 'number', 'name', 'due_date', 'memo',
  'line_account', 'line_item', 'line_description', 'line_amount', 'line_debit', 'line_credit', 'line_tag',
  // U-351: the cash kinds' bank or card account.
  'bank_account',
] as const;
export type TxnColumn = (typeof TXN_COLUMNS)[number];

const HEADER_FIELDS = ['type', 'date', 'number', 'name', 'due_date', 'memo', 'bank_account'] as const;
type HeaderField = (typeof HEADER_FIELDS)[number];

const TYPE_MAP: Record<string, TxnDocType> = {
  invoice: 'invoice',
  bill: 'bill',
  journal_entry: 'journal_entry',
  'journal entry': 'journal_entry',
  journal: 'journal_entry',
  'general journal': 'journal_entry',
  // U-351: cash kinds.
  check: 'check',
  expense: 'check',
  'card charge': 'check',
  card_charge: 'check',
  withdrawal: 'check',
  deposit: 'deposit',
  transfer: 'transfer',
};

/** U-351: the cash kinds (bank_account, one-row lines above zero, no items). */
export const CASH_DOC_TYPES: ReadonlySet<TxnDocType> = new Set<TxnDocType>(['check', 'deposit', 'transfer']);

/** A check number cell: digits only, 1 to 999999999. */
export function checkNumberOf(cell: string): number | null {
  if (!/^\d{1,9}$/.test(cell)) return null;
  const n = Number(cell);
  return n >= 1 ? n : null;
}

const TYPE_LIST = 'invoice, bill, journal_entry, check, deposit or transfer';

interface RawRow {
  rowNumber: number;
  cells: Partial<Record<TxnColumn, string>>;
  raw: Partial<Record<TxnColumn, unknown>>;
}

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v)).trim();

/** A real calendar date (2026-02-30 is not), or null. */
function isoDate(cell: string): string | null {
  let iso = toIsoDate(cell);
  // A spreadsheet date cell holds its serial number (days since 1899-12-30).
  if (!iso && /^\d{5}$/.test(cell)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Number(cell) * 86_400_000);
    iso = d.toISOString().slice(0, 10);
  }
  if (!iso) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d ? iso : null;
}

function err(rowNumber: number, field: string | undefined, code: string, message: string): ImportValidationError {
  return { rowNumber, ...(field ? { field } : {}), code, message };
}

export function parseTransactions(gridRows: string[][]): { documents: CanonicalTxnDocument[]; errors: ImportValidationError[]; lineCount: number } {
  const documents: CanonicalTxnDocument[] = [];
  const errors: ImportValidationError[] = [];
  const h = gridRows.findIndex((r) => {
    const cells = (r ?? []).map((c) => text(c).toLowerCase());
    return cells.includes('type') && cells.includes('date')
      && (cells.includes('line_amount') || cells.includes('line_debit') || cells.includes('line_credit'));
  });
  if (h === -1) {
    return {
      documents, lineCount: 0,
      errors: [err(0, undefined, 'IMPORT_HEADER_NOT_FOUND', `Could not find the header row (need columns: type, date and line_amount or line_debit / line_credit; all: ${TXN_COLUMNS.join(', ')}).`)],
    };
  }
  const header = (gridRows[h] ?? []).map((c) => text(c).toLowerCase());
  const col = new Map<TxnColumn, number>();
  for (const c of TXN_COLUMNS) {
    const i = header.indexOf(c);
    if (i !== -1) col.set(c, i);
  }

  // Group the rows (first appearance order); a blank group_id is a document of its own.
  const groups = new Map<string, RawRow[]>();
  let lineCount = 0;
  for (let i = h + 1; i < gridRows.length; i++) {
    const r = gridRows[i] ?? [];
    const cells: RawRow['cells'] = {};
    const raw: RawRow['raw'] = {};
    let any = false;
    for (const [c, idx] of col) {
      raw[c] = r[idx];
      const t = text(r[idx]);
      if (t) { cells[c] = t; any = true; }
    }
    if (!any) continue;
    lineCount++;
    const rowNumber = i + 1;
    const key = cells.group_id ? `g:${cells.group_id}` : `r:${rowNumber}`;
    const list = groups.get(key) ?? [];
    list.push({ rowNumber, cells, raw });
    groups.set(key, list);
  }

  for (const rows of groups.values()) {
    const doc = documentOf(rows, errors);
    if (doc) documents.push(doc);
  }
  return { documents, errors, lineCount };
}

/** One group's document, or null (its problems pushed to `errors`). */
function documentOf(rows: RawRow[], errors: ImportValidationError[]): CanonicalTxnDocument | null {
  const first = rows[0]!;
  const before = errors.length;

  // Header fields: one value per group (blank rows inherit it).
  const head: Partial<Record<HeaderField, string>> = {};
  for (const f of HEADER_FIELDS) {
    for (const r of rows) {
      const v = r.cells[f];
      if (v === undefined) continue;
      const norm = f === 'type' ? (TYPE_MAP[v.toLowerCase().replace(/\s+/g, ' ')] ?? `?${v.toLowerCase()}`)
        : f === 'date' || f === 'due_date' ? (isoDate(v) ?? v) : v;
      if (head[f] === undefined) head[f] = norm;
      else if (head[f] !== norm) {
        errors.push(err(r.rowNumber, f, 'IMPORT_MIXED_GROUP', `Row ${r.rowNumber}: this document's ${f} differs from its first row.`));
        break;
      }
    }
  }
  if (errors.length > before) return null;

  const typeRow = rows.find((r) => r.cells.type);
  const docType = head.type && !head.type.startsWith('?') ? head.type as TxnDocType : undefined;
  if (!typeRow) {
    errors.push(err(first.rowNumber, 'type', 'IMPORT_MISSING_FIELD', `Row ${first.rowNumber}: type is blank (${TYPE_LIST}).`));
  } else if (!docType) {
    errors.push(err(typeRow.rowNumber, 'type', 'IMPORT_UNKNOWN_TYPE', `Row ${typeRow.rowNumber}: type must be ${TYPE_LIST}.`));
  }
  const dateRow = rows.find((r) => r.cells.date);
  const date = dateRow ? isoDate(dateRow.cells.date!) : null;
  if (!dateRow) errors.push(err(first.rowNumber, 'date', 'IMPORT_MISSING_FIELD', `Row ${first.rowNumber}: date is blank.`));
  else if (!date) errors.push(err(dateRow.rowNumber, 'date', 'IMPORT_BAD_DATE', `Row ${dateRow.rowNumber}: date is not a date (YYYY-MM-DD or MM/DD/YYYY).`));
  const dueRow = rows.find((r) => r.cells.due_date);
  const dueDate = dueRow ? isoDate(dueRow.cells.due_date!) : null;
  if (dueRow && !dueDate) errors.push(err(dueRow.rowNumber, 'due_date', 'IMPORT_BAD_DATE', `Row ${dueRow.rowNumber}: due_date is not a date.`));
  if ((docType === 'invoice' || docType === 'bill') && !head.name) {
    errors.push(err(first.rowNumber, 'name', 'IMPORT_MISSING_FIELD', `Row ${first.rowNumber}: an ${docType === 'invoice' ? 'invoice needs its customer' : 'bill needs its vendor'} (name).`));
  }
  if (!docType) return null;
  const cash = CASH_DOC_TYPES.has(docType);
  const rowOf = (f: HeaderField) => (rows.find((r) => r.cells[f]) ?? first).rowNumber;
  if (cash) {
    headerProblems(docType, head, rowOf, errors);
  } else if (head.bank_account) {
    errors.push(err(rowOf('bank_account'), 'bank_account', 'IMPORT_FIELD_NOT_ALLOWED', `Row ${rowOf('bank_account')}: only a check, deposit or transfer takes bank_account.`));
  }
  if (docType === 'transfer' && rows.length > 1) {
    errors.push(err(rows[1]!.rowNumber, undefined, 'IMPORT_TRANSFER_LINES', `Row ${rows[1]!.rowNumber}: a transfer is one row.`));
  }

  const lines: CanonicalTxnLine[] = [];
  for (const r of rows) {
    const c = r.cells;
    let amount: InstanceType<typeof Decimal> | null = null;
    if (docType === 'journal_entry') {
      if (c.line_item) {
        errors.push(err(r.rowNumber, 'line_item', 'IMPORT_FIELD_NOT_ALLOWED', `Row ${r.rowNumber}: a journal entry line takes an account, not an item.`));
        continue;
      }
      if (c.line_amount !== undefined && (c.line_debit !== undefined || c.line_credit !== undefined)) {
        errors.push(err(r.rowNumber, 'line_amount', 'IMPORT_AMOUNT_INVALID', `Row ${r.rowNumber}: give line_amount or line_debit / line_credit, not both.`));
        continue;
      }
      if (c.line_amount === undefined && c.line_debit === undefined && c.line_credit === undefined) {
        errors.push(importAmountError(r.rowNumber, 'line_debit', ''));
        continue;
      }
      if (c.line_amount !== undefined) {
        const a = parseImportAmount(r.raw.line_amount, { signed: true });
        if (!isImportAmount(a)) { errors.push(importAmountError(r.rowNumber, 'line_amount', r.raw.line_amount)); continue; }
        amount = a;
      } else {
        const d = parseImportAmount(r.raw.line_debit);
        const k = parseImportAmount(r.raw.line_credit);
        if (!isImportAmount(d)) { errors.push(importAmountError(r.rowNumber, 'line_debit', r.raw.line_debit)); continue; }
        if (!isImportAmount(k)) { errors.push(importAmountError(r.rowNumber, 'line_credit', r.raw.line_credit)); continue; }
        amount = d.minus(k);
        if (d.decimalPlaces() > 2 || k.decimalPlaces() > 2) {
          const field = d.decimalPlaces() > 2 ? 'line_debit' : 'line_credit';
          errors.push(err(r.rowNumber, field, 'IMPORT_AMOUNT_CENTS', `Row ${r.rowNumber}: an amount has at most 2 decimal places (whole cents).`));
          continue;
        }
      }
      // Whole cents (U-303): a posted amount has at most 2 decimal places.
      if (amount.decimalPlaces() > 2) {
        errors.push(err(r.rowNumber, 'line_amount', 'IMPORT_AMOUNT_CENTS', `Row ${r.rowNumber}: an amount has at most 2 decimal places (whole cents).`));
        continue;
      }
      if (!c.line_account) {
        errors.push(err(r.rowNumber, 'line_account', 'IMPORT_MISSING_FIELD', `Row ${r.rowNumber}: line_account is blank.`));
        continue;
      }
      if (amount.isZero()) continue; // a zero journal line posts nothing
    } else if (cash) {
      const a = cashLineAmount(r, docType, errors);
      if (!a) continue;
      amount = a;
    } else {
      if (c.line_amount === undefined && (c.line_debit !== undefined || c.line_credit !== undefined)) {
        errors.push(err(r.rowNumber, 'line_amount', 'IMPORT_AMOUNT_INVALID', `Row ${r.rowNumber}: ${docType} lines take line_amount, not line_debit / line_credit.`));
        continue;
      }
      const a = parseImportAmount(r.raw.line_amount, { signed: true, blank: 'invalid' });
      if (!isImportAmount(a)) { errors.push(importAmountError(r.rowNumber, 'line_amount', r.raw.line_amount)); continue; }
      // Whole cents (U-303): every document's line amount, not only invoices'.
      if (a.decimalPlaces() > 2) {
        errors.push(err(r.rowNumber, 'line_amount', 'IMPORT_AMOUNT_CENTS', `Row ${r.rowNumber}: a ${docType === 'invoice' ? 'n invoice' : ' ' + docType.replace('_', ' ')} line amount has at most 2 decimal places.`));
        continue;
      }
      if (!c.line_account && !c.line_item) {
        errors.push(err(r.rowNumber, 'line_account', 'IMPORT_MISSING_FIELD', `Row ${r.rowNumber}: give line_account or line_item.`));
        continue;
      }
      amount = a;
    }
    lines.push({
      rowNumber: r.rowNumber,
      amount: importAmountText(amount),
      ...(c.line_account ? { account: c.line_account } : {}),
      ...(c.line_item ? { item: c.line_item } : {}),
      ...(c.line_description ? { description: c.line_description } : {}),
      ...(c.line_tag ? { tag: c.line_tag } : {}),
    });
  }
  if (errors.length > before) return null;

  const sum = lines.reduce((s, l) => s.plus(l.amount), new Decimal(0));
  if (docType === 'journal_entry') {
    if (lines.length === 0) {
      errors.push(err(first.rowNumber, 'line_debit', 'IMPORT_AMOUNT_INVALID', `Row ${first.rowNumber}: this journal entry has no amounts.`));
      return null;
    }
    if (!sum.isZero()) {
      errors.push(err(first.rowNumber, undefined, 'IMPORT_UNBALANCED', `Row ${first.rowNumber}: this journal entry's debits and credits differ by ${importAmountText(sum.abs())}.`));
      return null;
    }
  } else if (!sum.greaterThan(0)) {
    errors.push(err(first.rowNumber, 'line_amount', 'IMPORT_DOCUMENT_TOTAL', `Row ${first.rowNumber}: this ${docType}'s total must be above zero.`));
    return null;
  }
  return {
    rowNumber: first.rowNumber,
    groupId: first.cells.group_id ?? null,
    docType,
    date: date!,
    ...(head.number ? { number: head.number } : {}),
    ...(head.name ? { name: head.name } : {}),
    ...((docType === 'invoice' || docType === 'bill') && dueDate ? { dueDate } : {}),
    ...(head.memo ? { memo: head.memo } : {}),
    // U-351: only on the cash kinds, so the other kinds' documents (and their re-import hash) are as before.
    ...(cash ? { bankAccount: head.bank_account! } : {}),
    lines,
  };
}

/** U-351: a cash document's header problems (bank_account, number, name, due_date). */
function headerProblems(
  docType: TxnDocType, head: Partial<Record<HeaderField, string>>, rowOf: (f: HeaderField) => number, errors: ImportValidationError[],
): void {
  const kind = docType === 'check' ? 'check' : docType === 'deposit' ? 'deposit' : 'transfer';
  if (!head.bank_account) {
    errors.push(err(rowOf('type'), 'bank_account', 'IMPORT_MISSING_FIELD', `Row ${rowOf('type')}: a ${kind} needs its bank_account.`));
  }
  const notAllowed = (f: HeaderField, what: string) => {
    if (head[f]) errors.push(err(rowOf(f), f, 'IMPORT_FIELD_NOT_ALLOWED', `Row ${rowOf(f)}: a ${kind} takes no ${what}.`));
  };
  notAllowed('due_date', 'due_date');
  if (docType === 'check' && head.number) {
    // A numbered check from a bank account needs its payee (name): checked with the account (import-cash.ts),
    // since a card charge's number is only its reference.
    if (checkNumberOf(head.number) === null) {
      errors.push(err(rowOf('number'), 'number', 'IMPORT_CHECK_NUMBER_INVALID', `Row ${rowOf('number')}: a check number is digits only (1 to 999999999).`));
    }
  }
  if (docType !== 'check') notAllowed('number', 'number');
  if (docType === 'transfer') notAllowed('name', 'name');
}

/** U-351: a cash line's amount (above zero, whole cents, an account, no item), or null with its problem pushed. */
function cashLineAmount(r: RawRow, docType: TxnDocType, errors: ImportValidationError[]): InstanceType<typeof Decimal> | null {
  const c = r.cells;
  if (c.line_item) {
    errors.push(err(r.rowNumber, 'line_item', 'IMPORT_FIELD_NOT_ALLOWED', `Row ${r.rowNumber}: a ${docType} line takes an account, not an item.`));
    return null;
  }
  if (docType === 'transfer') {
    for (const f of ['line_description', 'line_tag'] as const) {
      if (c[f]) {
        errors.push(err(r.rowNumber, f, 'IMPORT_FIELD_NOT_ALLOWED', `Row ${r.rowNumber}: a transfer takes no ${f}.`));
        return null;
      }
    }
  }
  if (c.line_amount === undefined && (c.line_debit !== undefined || c.line_credit !== undefined)) {
    errors.push(err(r.rowNumber, 'line_amount', 'IMPORT_AMOUNT_INVALID', `Row ${r.rowNumber}: ${docType} lines take line_amount, not line_debit / line_credit.`));
    return null;
  }
  const a = parseImportAmount(r.raw.line_amount, { signed: true, blank: 'invalid' });
  if (!isImportAmount(a)) { errors.push(importAmountError(r.rowNumber, 'line_amount', r.raw.line_amount)); return null; }
  if (a.decimalPlaces() > 2) {
    errors.push(err(r.rowNumber, 'line_amount', 'IMPORT_AMOUNT_CENTS', `Row ${r.rowNumber}: a ${docType} line amount has at most 2 decimal places.`));
    return null;
  }
  if (!a.greaterThan(0)) {
    errors.push(err(r.rowNumber, 'line_amount', 'IMPORT_AMOUNT_NOT_POSITIVE', `Row ${r.rowNumber}: a ${docType} line amount must be above zero (the type gives the direction).`));
    return null;
  }
  if (!c.line_account) {
    errors.push(err(r.rowNumber, 'line_account', 'IMPORT_MISSING_FIELD', `Row ${r.rowNumber}: line_account is blank${docType === 'transfer' ? ' (the account the transfer goes to)' : ''}.`));
    return null;
  }
  return a;
}

/** Reads the upload (CSV UTF-8 or .xlsx; number cells exact). */
export async function parseTransactionsFile(buf: Buffer) {
  return parseTransactions(await readGrid(buf));
}
