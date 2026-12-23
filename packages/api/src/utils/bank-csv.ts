// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// How a bank CSV's amount cell is read. Banks write the same amount many
// ways: "1234.50", "1,234.50", "$12.50", "(12.50)", "12.50-", "12.50 DR".
// The result is a plain decimal STRING (never a float), so the stored amount
// is exactly what the file said.

import { AppError } from './errors.js';

export interface CsvAmount {
  /** The number as the file writes it: a plain signed decimal string. */
  value: string;
  /** Set when the cell itself says which way the money went (DR / CR). */
  direction?: 'in' | 'out';
}

/**
 * Reads one amount cell. A currency sign, spaces and thousands commas are
 * dropped. Parentheses and a trailing minus mean negative. A DR marker is
 * money out of the account and a CR marker money in, whatever sign
 * convention the file uses (the caller applies `direction` in place of the
 * file's sign rule). Null when the cell is blank or not a number.
 */
export function parseCsvAmount(raw: string | undefined | null): CsvAmount | null {
  let s = (raw ?? '').trim();
  if (!s) return null;
  let direction: 'in' | 'out' | undefined;
  const marker = /^(CR|DR)\b\.?\s*|\s*\b(CR|DR)\.?$/i.exec(s);
  if (marker) {
    direction = (marker[1] ?? marker[2])!.toUpperCase() === 'DR' ? 'out' : 'in';
    s = s.replace(marker[0], '').trim();
  }
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1).trim(); }
  if (s.endsWith('-')) { negative = !negative; s = s.slice(0, -1).trim(); }
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1).trim(); } else if (s.startsWith('+')) s = s.slice(1).trim();
  // Currency sign, spaces and thousands commas.
  s = s.replace(/[$€£\s]/g, '');
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
  s = s.replace(/,/g, '');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  if (s.startsWith('.')) s = `0${s}`;
  if (s.endsWith('.')) s = s.slice(0, -1);
  const isZero = /^0*(\.0*)?$/.test(s);
  return { value: `${negative && !isZero ? '-' : ''}${s}`, ...(direction ? { direction } : {}) };
}

/**
 * Splits a bank CSV into records. Like RFC 4180, a field that STARTS with a
 * quote may hold the delimiter, doubled quotes and line breaks. Unlike a
 * strict parser, a quote in the middle of an unquoted field is an ordinary
 * character: banks write inch marks and nicknames unquoted
 * (HOME DEPOT 2" PVC), and a strict parser reads that quote as the start of
 * a quoted field and swallows the rows after it. CRLF, LF and CR end a
 * record; a UTF-8 byte-order mark is dropped; blank records are skipped;
 * fields are trimmed. The delimiter is a tab when the header line has one,
 * else a comma. A field that starts with a quote and never closes it is a
 * 400 CSV_MALFORMED naming the record it starts in.
 */
export function parseBankCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstBreak = src.search(/[\r\n]/);
  const delim = (firstBreak === -1 ? src : src.slice(0, firstBreak)).includes('\t') ? '\t' : ',';

  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  // True once the field's quoted part has closed: later quotes are ordinary.
  let quoted = false;
  let quoteStartRecord = 0;
  const endField = (): void => { record.push(field.trim()); field = ''; quoted = false; };
  const endRecord = (): void => {
    endField();
    if (record.some((c) => c !== '')) records.push(record);
    record = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch !== '"') field += ch;
      else if (src[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; quoted = true; }
      continue;
    }
    if (ch === '"' && !quoted && field.trim() === '') {
      inQuotes = true;
      field = '';
      quoteStartRecord = records.length + 1;
    } else if (ch === delim) endField();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRecord();
    } else field += ch;
  }
  if (inQuotes) {
    throw AppError.badRequest(
      `The CSV file has a quoted field that never ends (it starts on line ${quoteStartRecord} of the file's records).`,
      'CSV_MALFORMED',
    );
  }
  if (field !== '' || record.length > 0) endRecord();
  return records;
}
