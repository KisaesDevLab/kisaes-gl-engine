// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The import write fence (U-310, imports-fence-v1; ClientLedger P35.1).
 *
 * While an import batch of a company is 'committing' or 'undoing' (the
 * durable marker: claimForCommit and startUndo write it in their own
 * committed transactions), every other write that posts or changes the
 * company's books is refused with 409 IMPORT_RUNNING, whoever sends it:
 * people, LAN workstations, AI connections, scheduled jobs in the engine.
 * Reads are never refused. Every batch kind is fenced.
 *
 * Two choke points call assertNoImportRunning:
 *   - middleware/company.ts companyContext: every company-scoped HTTP write
 *     (the maintenance drain's book-write rule, drainCounts), except the
 *     imports routes, which answer IMPORT_BUSY themselves;
 *   - ledger.service.ts checkLockDate: the closed-period check every posting,
 *     edit, void, delete, payment, application, reconciliation, sales tax
 *     payment and template run passes, in process, whoever called it.
 *
 * The batch's own job runs inside runAsImportJob and passes for its company.
 *
 * A leaf module (database, errors, AsyncLocalStorage only) so the ledger and
 * the HTTP middleware can import it without a cycle through the batch service.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../db/index.js';
import { AppError } from '../../utils/errors.js';

export const IMPORT_RUNNING = 'IMPORT_RUNNING';

/**
 * kind: the batch kind, set only around the part of a job that posts a kind's
 * own content (U-276: `qbd_sdk` around the staged package, the only kind the
 * ledger's historical mode accepts).
 */
interface ImportJobMarker { tenantId: string; companyId: string; batchId: string; kind?: string }

const jobStore = new AsyncLocalStorage<ImportJobMarker>();

/** Runs an import batch's commit, undo or cleanup job: its own writes pass the fence for its company. */
export function runAsImportJob<T>(marker: ImportJobMarker, fn: () => Promise<T>): Promise<T> {
  return jobStore.run({ ...marker }, fn);
}

/** The import job the current async context belongs to, if any. */
export function currentImportJob(): Readonly<ImportJobMarker> | undefined {
  return jobStore.getStore();
}

type StaleSettler = (tenantId: string, companyId: string) => Promise<number>;
let staleSettler: StaleSettler | null = null;

/**
 * import-batch.service registers settleStaleBatches here (no import cycle):
 * a batch a job left running when its final status write was lost (no job in
 * this process, lock free, over 60 s) is settled before an HTTP write is
 * refused for it, so a lost write never fences the books until a restart.
 */
export function setStaleImportSettler(fn: StaleSettler): void {
  staleSettler = fn;
}

export function importRunning(details: Record<string, unknown>): AppError {
  return AppError.conflict('An import is running for this company. Try again when it has finished.', IMPORT_RUNNING, details);
}

/**
 * The running batch fencing (tenantId, companyId), if any. A null company
 * (a company-less write, visible in every company's books) is fenced by a
 * running batch of any company of the tenant. ownBatchId is never returned.
 */
export async function runningImportBatch(
  ex: DbOrTx, tenantId: string, companyId: string | null | undefined, ownBatchId?: string,
): Promise<{ id: string; companyId: string; status: string } | null> {
  const r = await ex.execute(sql`
    SELECT id::text AS id, company_id::text AS company_id, status FROM import_batches
    WHERE tenant_id = ${tenantId} AND status IN ('committing', 'undoing')
      ${companyId ? sql`AND company_id = ${companyId}` : sql``}
      ${ownBatchId ? sql`AND id <> ${ownBatchId}::uuid` : sql``}
    ORDER BY created_at, id LIMIT 1`);
  const row = (r.rows as Array<{ id: string; company_id: string; status: string }>)[0];
  return row ? { id: row.id, companyId: row.company_id, status: row.status } : null;
}

/**
 * 409 IMPORT_RUNNING {batchId, status} while an import batch of the company
 * is committing or undoing, unless the caller is that batch's own job (which
 * holds the company import lock, so no other batch of the company can run).
 */
export async function assertNoImportRunning(ex: DbOrTx, tenantId: string, companyId: string | null | undefined): Promise<void> {
  const job = jobStore.getStore();
  if (job && job.tenantId === tenantId && companyId && job.companyId === companyId) return;
  const own = job && job.tenantId === tenantId ? job.batchId : undefined;
  let running = await runningImportBatch(ex, tenantId, companyId, own);
  if (!running) return;
  // Only outside a caller's transaction (the HTTP check): settling deletes rows in its own transaction,
  // which could wait on row locks the caller's open transaction holds.
  if (staleSettler && ex === db && (await staleSettler(tenantId, running.companyId)) > 0) {
    running = await runningImportBatch(ex, tenantId, companyId, own);
    if (!running) return;
  }
  throw importRunning({ batchId: running.id, status: running.status });
}
