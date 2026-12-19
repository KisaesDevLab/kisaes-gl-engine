// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Merged accounts (account-merge-guard-v1, U-356). An account merge
// (account-merge.service.ts) leaves the source inactive with merged_into_id
// naming the kept account. A form opened before the merge (another
// workstation, a LAN client, an old MCP proposal) can still send the source's
// id afterwards; every writer that saves an account reference calls this guard
// and the request is refused with
//
//   409 ACCOUNT_MERGED
//   { error: { message, code: 'ACCOUNT_MERGED',
//              details: { accountId, mergedInto: { id, accountNumber, name } } } }
//
// so the client can say "This account was merged into 10400 Other Current
// Assets". Reads and reports are unchanged: history on the merged account (its
// audit rows, an old saved report) still shows.
//
// No row lock is taken (a share lock on account rows that the posting later
// updates is the deadlock posting-lock-order.race.test.ts guards against). A
// posting already past this check when the merge commits is the case the merge
// handles already: merging the source again sweeps the late line.

import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { DbOrTx } from '../db/index.js';
import { accounts } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { hiddenAccountIds } from './visibility.js';

export const ACCOUNT_MERGED = 'ACCOUNT_MERGED';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface MergedAccountInfo {
  accountId: string;
  mergedInto: { id: string; accountNumber: string | null; name: string | null };
}

/** The 409 for a merged account. The kept account's number and name are left out when the viewer may not see it (U-33). */
export async function accountMergedError(info: MergedAccountInfo): Promise<AppError> {
  const hidden = await hiddenAccountIds();
  const into = hidden.includes(info.mergedInto.id)
    ? { id: info.mergedInto.id, accountNumber: null, name: null }
    : info.mergedInto;
  const label = [into.accountNumber, into.name].filter((v) => !!v).join(' ');
  return AppError.conflict(
    label ? `This account was merged into ${label}. Choose that account instead.` : 'This account was merged into another account. Choose that account instead.',
    ACCOUNT_MERGED,
    { accountId: info.accountId, mergedInto: into },
  );
}

/** The first of `accountIds` (this tenant's) that was merged away, with the account it was merged into; null when none. */
export async function findMergedAccount(executor: DbOrTx, tenantId: string, accountIds: ReadonlyArray<string | null | undefined>): Promise<MergedAccountInfo | null> {
  const unique = [...new Set(accountIds.filter((v): v is string => typeof v === 'string' && v.length > 0).map((v) => v.toLowerCase()))];
  if (unique.length === 0) return null;
  const kept = alias(accounts, 'kept');
  const [row] = await executor
    .select({ id: accounts.id, intoId: accounts.mergedIntoId, intoNumber: kept.accountNumber, intoName: kept.name })
    .from(accounts)
    .leftJoin(kept, and(eq(kept.id, accounts.mergedIntoId), eq(kept.tenantId, tenantId)))
    .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.id, unique), isNotNull(accounts.mergedIntoId)))
    .orderBy(accounts.id)
    .limit(1);
  if (!row || !row.intoId) return null;
  return { accountId: row.id, mergedInto: { id: row.intoId, accountNumber: row.intoNumber ?? null, name: row.intoName ?? null } };
}

/** 409 ACCOUNT_MERGED when any of `accountIds` (this tenant's) was merged into another account. Unknown ids pass (the caller's own checks refuse them). */
export async function assertAccountsNotMerged(executor: DbOrTx, tenantId: string, accountIds: ReadonlyArray<string | null | undefined>): Promise<void> {
  const found = await findMergedAccount(executor, tenantId, accountIds);
  if (found) throw await accountMergedError(found);
}

/** Every uuid in a JSON value (rule conditions and actions, draft lines): the ids a JSON column may hold. */
export function uuidsIn(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.match(UUID_RE) ?? [];
}

/** assertAccountsNotMerged over every uuid in JSON values (only ids of this tenant's merged accounts refuse). */
export async function assertJsonNamesNoMergedAccount(executor: DbOrTx, tenantId: string, ...values: unknown[]): Promise<void> {
  const ids = values.flatMap(uuidsIn);
  if (ids.length > 0) await assertAccountsNotMerged(executor, tenantId, ids);
}

