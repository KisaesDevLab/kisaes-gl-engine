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
  + 'header-only edit: the body sends it back as GET reads it (same date, contact, posting header fields and form lines) and only '
  + 'header fields (memo, number or reference, message, notes, layout, print-later) are written; its lines, tax rows, totals and '
  + 'applications stay as imported. Any other edit is 409 IMPORT_HISTORICAL_LOCKED {transactionId, changed[]} (409 '
  + 'INVENTORY_FROZEN_BEFORE {date} for one with inventory parts inside the freeze date); void and delete are unchanged.';

/** The GET route note (describe()) of every record that reports where it came from. */
export const SOURCE_NOTE = 'source (imports-historical-edit-v1): where the transaction came from, null when entered; '
  + 'import_historical = a history import, which takes header-only edits (409 IMPORT_HISTORICAL_LOCKED otherwise).';
