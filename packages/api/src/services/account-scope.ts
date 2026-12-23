// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { DbOrTx } from '../db/index.js';
import { accounts } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';

/**
 * Of `ids`, the accounts the caller may name: this tenant's, and with a
 * `companyId` that company's or shared (company_id NULL), the rule the
 * ledger applies to posting lines (ledger.assertAccountsInScope).
 */
export async function accountIdsInScope(
  executor: DbOrTx, tenantId: string, companyId: string | null, ids: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  const rows = await executor.select({ id: accounts.id }).from(accounts).where(and(
    eq(accounts.tenantId, tenantId),
    inArray(accounts.id, unique),
    ...(companyId ? [or(isNull(accounts.companyId), eq(accounts.companyId, companyId))] : []),
  ));
  return new Set(rows.map((r) => r.id));
}

/** 400 when any of `ids` is out of scope. The answer is the same for an unknown id and another client's. */
export async function assertAccountIdsInScope(
  executor: DbOrTx, tenantId: string, companyId: string | null, ids: readonly string[],
  message = 'One of the accounts was not found.',
): Promise<void> {
  // uuids compare without case in Postgres; the rows come back in lower case.
  const wanted = ids.map((id) => id.toLowerCase());
  const found = await accountIdsInScope(executor, tenantId, companyId, wanted);
  if (wanted.some((id) => !found.has(id))) throw AppError.badRequest(message, 'ACCOUNT_NOT_FOUND');
}
