// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Disaster-recovery bundle as a background job. Building the bundle (every
// tenant, every attachment) takes minutes on a real installation, longer than
// any proxy waits for one request (nginx 60 s, Cloudflare 100 s). The page
// starts a job, polls its status, then downloads each part through
// GET /backup/system/parts/:fileName.
//
// The job IS the backup_runs row (kind 'dr_bundle'): its id is the job id
// and its status, error and parts are the job's. Nothing else is stored, and
// the passphrase lives only in this process's memory while the build runs.

import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { backupRuns } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { log } from '../utils/logger.js';
import { createSystemBackup } from './backup.service.js';
import {
  startBackupRun,
  sweepStaleRuns,
  type BackupRunStatus,
  type RunDestinations,
} from './backup-run-log.service.js';

export const DR_BUNDLE_INTERRUPTED =
  'The server restarted while the bundle was being built. Start it again.';

// Jobs this process is building. MyBooks runs one API process, so a
// 'running' dr_bundle row that is not here and began before this process
// started was cut off by a restart; it is marked failed at once instead of
// blocking new bundles until the six-hour stale sweep.
const inFlight = new Set<string>();
const processStartedAt = new Date();

export interface DrBundleJobView {
  jobId: string;
  status: BackupRunStatus;
  startedAt: string;
  finishedAt: string | null;
  sizeBytes: number | null;
  /** Files to download, in order. Empty until the build has finished. */
  parts: Array<{ fileName: string; size: number }>;
  error: string | null;
}

type RunRow = typeof backupRuns.$inferSelect;

async function failIfInterrupted(row: RunRow): Promise<RunRow> {
  if (row.status !== 'running' || inFlight.has(row.id) || row.startedAt >= processStartedAt) return row;
  const [updated] = await db.update(backupRuns)
    .set({ status: 'failed', error: DR_BUNDLE_INTERRUPTED })
    .where(and(eq(backupRuns.id, row.id), eq(backupRuns.status, 'running')))
    .returning();
  return updated ?? row;
}

function toView(row: RunRow): DrBundleJobView {
  const done = row.status === 'success' || row.status === 'partial';
  const local = (row.destinations as RunDestinations | null)?.local;
  return {
    jobId: row.id,
    status: row.status as BackupRunStatus,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    sizeBytes: row.sizeBytes ?? null,
    parts: done ? (local?.parts ?? []) : [],
    error: row.error ?? null,
  };
}

/** Start building a DR bundle in the background; returns its job id at once.
 *  One bundle at a time: a second start while one runs is a 409 naming it. */
export async function startDrBundleJob(passphrase: string, userId: string | undefined): Promise<{ jobId: string }> {
  await sweepStaleRuns();
  const running = await db.select().from(backupRuns)
    .where(and(eq(backupRuns.kind, 'dr_bundle'), eq(backupRuns.status, 'running')))
    .orderBy(desc(backupRuns.startedAt));
  for (const row of running) {
    const current = await failIfInterrupted(row);
    if (current.status === 'running') {
      throw AppError.conflict(
        'A disaster-recovery bundle is already being built. Wait for it to finish, then download it.',
        'DR_BUNDLE_RUNNING',
        { jobId: current.id },
      );
    }
  }

  const jobId = await startBackupRun({ kind: 'dr_bundle', trigger: 'manual' });
  if (!jobId) throw new AppError(500, 'Could not start the bundle', 'DR_BUNDLE_START_FAILED');
  inFlight.add(jobId);
  void createSystemBackup(passphrase, userId, {
    includeAttachments: true,
    runTrigger: 'manual',
    runKind: 'dr_bundle',
    runId: jobId,
  })
    // createSystemBackup has already marked the run failed with the reason.
    .catch((err: unknown) => {
      log.error({ component: 'dr-bundle', event: 'build_failed', jobId, message: err instanceof Error ? err.message : String(err) });
    })
    .finally(() => inFlight.delete(jobId));
  return { jobId };
}

/** The job's status, and its parts once built. */
export async function getDrBundleJob(jobId: string): Promise<DrBundleJobView> {
  const [row] = await db.select().from(backupRuns)
    .where(and(eq(backupRuns.id, jobId), eq(backupRuns.kind, 'dr_bundle')))
    .limit(1);
  if (!row) throw AppError.notFound('Bundle job not found');
  return toView(await failIfInterrupted(row));
}

/** Test hook: forget the in-process job set. */
export function _resetDrBundleJobsForTest(): void {
  inFlight.clear();
}
