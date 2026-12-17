// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// U-351 (imports-transactions-cash-v1): the cash kinds of a spreadsheet
// documents file (check and its aliases, deposit, transfer), parsed only (no
// database). The commit side is in routes/import-documents-cash.routes.test.ts.

import { describe, it, expect } from 'vitest';
import { parseTransactions, checkNumberOf } from './transactions.js';

const HEADER = ['group_id', 'type', 'date', 'number', 'name', 'due_date', 'memo', 'bank_account',
  'line_account', 'line_item', 'line_description', 'line_amount', 'line_debit', 'line_credit', 'line_tag'];

type Cells = Partial<Record<(typeof HEADER)[number], string>>;
const row = (c: Cells) => HEADER.map((h) => c[h] ?? '');
const parse = (rows: Cells[]) => parseTransactions([HEADER, ...rows.map(row)]);
const codes = (rows: Cells[]) => parse(rows).errors.map((e) => [e.rowNumber, e.field ?? null, e.code]);

const check: Cells = { type: 'check', date: '2026-09-02', bank_account: 'Checking', line_account: 'Office Supplies', line_amount: '42.10' };

describe('U-351 cash kinds: parse', () => {
  it('reads every type and alias; one row is one document without a group', () => {
    const { documents, errors } = parse([
      { ...check, number: '1201', name: 'Cedar Supply' },
      { ...check, type: 'Expense' },
      { ...check, type: 'card charge', bank_account: 'Visa' },
      { ...check, type: 'Card_Charge' },
      { ...check, type: 'WITHDRAWAL' },
      { type: 'deposit', date: '2026-09-03', bank_account: 'Checking', line_account: 'Sales', line_amount: '100.00', name: 'Prairie Fork' },
      { type: 'deposit', date: '2026-09-03', bank_account: 'Checking', line_account: 'Sales', line_amount: '100.00' },
      { type: 'transfer', date: '2026-09-04', bank_account: 'Checking', line_account: 'Savings', line_amount: '500.00', memo: 'Move' },
    ]);
    expect(errors).toEqual([]);
    expect(documents.map((d) => d.docType)).toEqual(['check', 'check', 'check', 'check', 'check', 'deposit', 'deposit', 'transfer']);
    // Two deposits on the same day stay two documents.
    expect(documents[5]!.rowNumber).not.toBe(documents[6]!.rowNumber);
    expect(documents[0]).toEqual({
      rowNumber: 2, groupId: null, docType: 'check', date: '2026-09-02', number: '1201', name: 'Cedar Supply', bankAccount: 'Checking',
      lines: [{ rowNumber: 2, amount: '42.10', account: 'Office Supplies' }],
    });
    expect(documents[7]).toMatchObject({ bankAccount: 'Checking', memo: 'Move', lines: [{ account: 'Savings', amount: '500.00' }] });
  });

  it('a split check is one group; amounts stay the cells exactly', () => {
    const { documents, errors } = parse([
      { ...check, group_id: 'C1', number: '1202', name: 'Cedar Supply', line_amount: '10.05', line_description: 'Paper' },
      { group_id: 'C1', line_account: 'Repairs', line_amount: '0.95', line_tag: 'North Barn' },
    ]);
    expect(errors).toEqual([]);
    expect(documents).toHaveLength(1);
    expect(documents[0]!.lines).toEqual([
      { rowNumber: 2, amount: '10.05', account: 'Office Supplies', description: 'Paper' },
      { rowNumber: 3, amount: '0.95', account: 'Repairs', tag: 'North Barn' },
    ]);
  });

  it('other kinds keep their documents as before (no bankAccount key) and refuse bank_account', () => {
    const inv: Cells = { type: 'invoice', date: '2026-09-02', name: 'A', line_account: 'Sales', line_amount: '10.00' };
    expect(Object.keys(parse([inv]).documents[0]!)).not.toContain('bankAccount');
    expect(codes([{ ...inv, bank_account: 'Checking' }])).toEqual([[2, 'bank_account', 'IMPORT_FIELD_NOT_ALLOWED']]);
  });

  it('row problems carry the column', () => {
    expect(codes([
      { ...check, bank_account: '' },
      { ...check, line_amount: '0' },
      { ...check, line_amount: '-5.00' },
      { ...check, line_amount: '1.005' },
      { ...check, line_account: '' },
      { ...check, line_item: 'Widget' },
      { ...check, line_amount: '', line_debit: '5.00' },
      { ...check, number: '12A', name: 'Cedar Supply' },
      { ...check, number: '0', name: 'Cedar Supply' },
      { ...check, number: '1203' },
      { ...check, due_date: '2026-10-01' },
    ])).toEqual([
      [2, 'bank_account', 'IMPORT_MISSING_FIELD'],
      [3, 'line_amount', 'IMPORT_AMOUNT_NOT_POSITIVE'],
      [4, 'line_amount', 'IMPORT_AMOUNT_NOT_POSITIVE'],
      [5, 'line_amount', 'IMPORT_AMOUNT_CENTS'],
      [6, 'line_account', 'IMPORT_MISSING_FIELD'],
      [7, 'line_item', 'IMPORT_FIELD_NOT_ALLOWED'],
      [8, 'line_amount', 'IMPORT_AMOUNT_INVALID'],
      [9, 'number', 'IMPORT_CHECK_NUMBER_INVALID'],
      [10, 'number', 'IMPORT_CHECK_NUMBER_INVALID'],
      [11, 'name', 'IMPORT_MISSING_FIELD'],
      [12, 'due_date', 'IMPORT_FIELD_NOT_ALLOWED'],
    ]);
    const dep: Cells = { type: 'deposit', date: '2026-09-03', bank_account: 'Checking', line_account: 'Sales', line_amount: '100.00' };
    const xfer: Cells = { type: 'transfer', date: '2026-09-04', bank_account: 'Checking', line_account: 'Savings', line_amount: '500.00' };
    expect(codes([
      { ...dep, number: '7' },
      { ...xfer, name: 'Someone' },
      { ...xfer, number: '8' },
      { ...xfer, line_description: 'x' },
      { ...xfer, group_id: 'T', line_amount: '1.00' },
      { group_id: 'T', line_account: 'Savings', line_amount: '2.00' },
    ])).toEqual([
      [2, 'number', 'IMPORT_FIELD_NOT_ALLOWED'],
      [3, 'name', 'IMPORT_FIELD_NOT_ALLOWED'],
      [4, 'number', 'IMPORT_FIELD_NOT_ALLOWED'],
      [5, 'line_description', 'IMPORT_FIELD_NOT_ALLOWED'],
      [7, null, 'IMPORT_TRANSFER_LINES'],
    ]);
    expect(codes([{ ...check, type: 'payment' }])).toEqual([[2, 'type', 'IMPORT_UNKNOWN_TYPE']]);
  });

  it('check numbers are digits only, 1 to 999999999', () => {
    expect([checkNumberOf('1'), checkNumberOf('001201'), checkNumberOf('999999999')]).toEqual([1, 1201, 999999999]);
    expect([checkNumberOf('0'), checkNumberOf('1e3'), checkNumberOf('1000000000'), checkNumberOf('-3'), checkNumberOf('12.0')])
      .toEqual([null, null, null, null, null]);
  });
});
