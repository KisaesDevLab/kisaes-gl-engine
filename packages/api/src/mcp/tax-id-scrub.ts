// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Takes tax ids and bank numbers out of free text (payroll files, staff
// notes): 9 digits in the groups of an SSN (3-2-4) or an EIN (2-7), with
// spaces, dots, slashes or any kind of dash between the groups, or with only
// some of the separators; and any run of 9 or more digits. An amount or check
// number followed by a date (900.00 2026-06-15) is left alone.

const SEP = '[-.\\s_/\\u2010-\\u2015\\u2212]{0,3}';
const PATTERNS = [`\\d{3}${SEP}\\d{2}${SEP}(?!(?:19|20)\\d{2}-\\d{2}-\\d{2}(?!\\d))\\d{4}`, `\\d{2}${SEP}\\d{7}`, '\\d{9,}'].map((p) => new RegExp(`(?<!\\d)${p}(?!\\d)`, 'g'));

export function scrub(value: string): string {
  return PATTERNS.reduce((text, pattern) => text.replace(pattern, '[number removed]'), value);
}
