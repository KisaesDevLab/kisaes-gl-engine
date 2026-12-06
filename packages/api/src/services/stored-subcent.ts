// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Stored sub-cent amounts, by engine mode (whole-cent-postings-v1, U-303).
 *
 * The whole-cent rule refuses a new amount with a non-zero third or fourth
 * decimal. Books kept before the rule can hold such amounts (the columns are
 * decimal(19,4)), and under the strict rule a document that holds one can no
 * longer be edited at all, duplicated, or repeated by a schedule: its own
 * stored lines are refused when they come back unchanged.
 *
 * Desktop mode keeps the strict rule (a legacy document is corrected or
 * voided). In server mode (MyBooks Online, CL_MODE unset) an amount that is
 * already stored may be kept:
 *   - an edit may send a stored line or header amount back unchanged
 *     (ledger.updateTransaction checks each one against the stored row);
 *   - a server-made copy of a stored document (Duplicate, the recurring
 *     clone) may carry its amounts.
 * A new or changed sub-cent amount is refused in both modes, on every route.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import { AMOUNT_SUBCENT, setStoredSubCentAllowance } from '@kis-books/shared';
import { isDesktop } from '../desktop/profile.js';

let forcedForTests: boolean | null = null;

/** True when a stored sub-cent amount may be kept (server mode). */
export function keepsStoredSubCent(): boolean {
  return forcedForTests ?? !isDesktop();
}

/** Test hook: force the answer (true = server rule, false = desktop rule), or null to follow the engine mode again. */
export function _setKeepsStoredSubCentForTests(value: boolean | null): void {
  forcedForTests = value;
}

const storage = new AsyncLocalStorage<{ kind: 'edit-parse' | 'copy' }>();

// The request schemas (shared) ask here whether a sub-cent amount is let
// through to the service, which then judges it against the stored row.
setStoredSubCentAllowance(() => storage.getStore() !== undefined);

function onlySubCentIssues(err: ZodError): boolean {
  return err.errors.length > 0 && err.errors.every((i) => i.code === 'custom'
    && (i as { params?: { code?: string } }).params?.code === AMOUNT_SUBCENT);
}

/**
 * Parse the body of an EDIT of a stored document. Strict first; when the
 * only refusals are sub-cent amounts and the mode keeps stored ones, the
 * body is parsed again with those let through. The caller must hand the
 * result to a service that ends in ledger.updateTransaction, which refuses
 * every sub-cent amount that is not the stored one.
 */
export function parseEditBody<S extends ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  try {
    return schema.parse(body) as z.infer<S>;
  } catch (err) {
    if (!(err instanceof ZodError) || !keepsStoredSubCent() || !onlySubCentIssues(err)) throw err;
    return storage.run({ kind: 'edit-parse' }, () => schema.parse(body) as z.infer<S>);
  }
}

/**
 * Run a server-made copy of a stored document (Duplicate, the recurring
 * clone): inside, ledger.postTransaction takes the copied amounts as they
 * are stored. Outside server mode this is a plain call.
 */
export function copyingStoredDocument<T>(fn: () => Promise<T>): Promise<T> {
  if (!keepsStoredSubCent()) return fn();
  return storage.run({ kind: 'copy' }, fn);
}

/** Whether the current call is a copy started by copyingStoredDocument. */
export function isCopyingStoredDocument(): boolean {
  return storage.getStore()?.kind === 'copy';
}
