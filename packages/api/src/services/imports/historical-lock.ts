// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * imports-historical-edit-v1: a transaction a history import posted
 * (transactions.source = 'import_historical', U-276) keeps its posting.
 * The document routes take a header-only edit (historical-edit.ts); every
 * other edit is 409 IMPORT_HISTORICAL_LOCKED, or 409 INVENTORY_FROZEN_BEFORE
 * as before for a document with inventory parts inside the freeze date
 * (imports-inventory-freeze-v1). Void and delete are unchanged.
 *
 * This module has no ledger import, so ledger.updateTransaction can use it as
 * its backstop for every edit path.
 */

import { z } from 'zod';
import type { DbOrTx } from '../../db/index.js';
import { AppError } from '../../utils/errors.js';
import { frozenHistoryError } from '../inventory-costing.service.js';

/** transactions.source of what a historical package posted; source_id is the source's transaction id. */
export const HISTORICAL_SOURCE = 'import_historical';

export const IMPORT_HISTORICAL_LOCKED = 'IMPORT_HISTORICAL_LOCKED';

export const IMPORT_HISTORICAL_LOCKED_MESSAGE = 'This entry came from your QuickBooks history. You can change its memo and reference; '
  + 'to change amounts, void it and enter a new one.';

/** The transaction was posted by a history import. */
export function isHistorical(row: { source?: string | null } | null | undefined): boolean {
  return row?.source === HISTORICAL_SOURCE;
}

/**
 * The refusal of an edit that would change an imported transaction's
 * posting: INVENTORY_FROZEN_BEFORE {date} for a document with inventory parts
 * inside the freeze date (unchanged since imports-inventory-freeze-v1), else
 * 409 IMPORT_HISTORICAL_LOCKED {transactionId, changed?} (changed: the request
 * fields that differ from the stored document, when the route compared them).
 */
export async function historicalLockedError(executor: DbOrTx, tenantId: string, txnId: string, changed: readonly string[] = []): Promise<AppError> {
  const frozen = await frozenHistoryError(executor, tenantId, txnId);
  if (frozen) return frozen;
  return AppError.conflict(IMPORT_HISTORICAL_LOCKED_MESSAGE, IMPORT_HISTORICAL_LOCKED, {
    transactionId: txnId, ...(changed.length > 0 ? { changed: [...changed] } : {}),
  });
}

/** The PUT route note (describe()) of every document a history import posts. */
export const HISTORICAL_EDIT_NOTE = 'imports-historical-edit-v1: a transaction a history import posted (source import_historical) takes a '
  + 'header-only edit: the body sends it back as GET reads it (same date, contact, posting header fields and form lines; a line '
  + 'description left out = none) and only header fields (memo, number or reference, message, notes, layout, print-later) and tags '
  + '(reporting only: line tagId and header tagIds are written) are written; its line amounts, tax rows, totals and '
  + 'applications stay as imported. Any other edit is 409 IMPORT_HISTORICAL_LOCKED {transactionId, changed[]} (409 '
  + 'INVENTORY_FROZEN_BEFORE {date} for one with inventory parts inside the freeze date); void and delete are unchanged.';

/** The PUT /checks/:id and PUT /transactions/:id (expense) note of an imported check or card charge (imports-historical-expense-v1). */
export const HISTORICAL_EXPENSE_EDIT_NOTE = 'imports-historical-expense-v1: a check or card charge a history import posted (txnType expense, '
  + 'source import_historical) takes a header-only edit: the body sends it back as stored (same date, contact when sent, amount on '
  + 'PUT /checks/:id, bank or pay-from account, and every line but the pay-from line, in order; the native line rules are not applied '
  + 'to the lines sent back) and only memo, txnNumber (expense), payeeNameOnCheck, payeeAddress, printedMemo, checkNumber (checks: '
  + 'a changed number is checked for duplicates as on any edit; txnNumber follows it when it held the old number) and tags are '
  + 'written (header tagIds of another company or tenant: 400 VALIDATION_ERROR, nothing written). With no line but its pay-from '
  + 'line, PUT /transactions/:id sends no lines, expenseAccountId or amount. Any other edit, or printLater true, is 409 '
  + 'IMPORT_HISTORICAL_LOCKED {transactionId, changed[]}.';

/** The GET route note (describe()) of every record that reports where it came from. */
export const SOURCE_NOTE = 'source (imports-historical-edit-v1): where the transaction came from, null when entered; '
  + 'import_historical = a history import, which takes header-only edits (409 IMPORT_HISTORICAL_LOCKED otherwise).';

/** OpenAPI: a record's source (SOURCE_NOTE). */
export const sourceDoc = z.string().nullable()
  .describe('where the transaction came from: import_historical for a history import, null when entered here');

/** OpenAPI: a sales document's tax rows as stored (imports-historical-edit-v1). */
export const salesTaxRowsDoc = z.array(z.object({
  salesTaxId: z.string().uuid().nullable(),
  taxItemId: z.string().uuid().nullable(),
  taxItemName: z.string().nullable(),
  agencyId: z.string().uuid().nullable(),
  agencyContactId: z.string().uuid().nullable(),
  agencyName: z.string().nullable(),
  rate: z.string().nullable().describe('6 decimals'),
  base: z.string(),
  tax: z.string().describe('the tax posted, 4 decimals'),
  taxCodeId: z.string().uuid().nullable(),
})).describe('the tax the document posted, one row per tax item or agency');

/** OpenAPI: the 200 reply `{key: record}` of a GET /:id, naming the fields this capability adds (the rest pass through). */
export function recordResponseDoc(key: string, opts: { salesTaxRows?: boolean } = {}) {
  return z.object({
    [key]: z.object({ source: sourceDoc, ...(opts.salesTaxRows ? { salesTaxRows: salesTaxRowsDoc } : {}) }).passthrough(),
  });
}
