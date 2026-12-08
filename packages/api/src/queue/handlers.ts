// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * JOB_HANDLERS — what each background job does, shared by every consumer:
 * the worker package (server) and the in-process worker (desktop). Each
 * handler is the thin wiring the BullMQ processors used to carry around an
 * api service; the services own the work and record success or failure on
 * their own rows, so a handler only has to call them and let a throw fail
 * the attempt.
 *
 * Retries and dead-lettering stay where they were: the extract service
 * routes config/validation failures to review itself and rethrows transient
 * errors so the backend retries (ctx.isFinalAttempt is available to handlers
 * that need it; none of today's six does).
 */

import type { JobData, JobHandler, JobName } from './job-queue.js';
import { processRender, processExtractPage } from '../services/extraction/extraction.service.js';
import { runStatementParseJob } from '../services/ai-statement-parser.service.js';
import { runBillCaptureJob } from '../services/bill-capture.service.js';
import { generateReportPackRun } from '../services/report-pack-generate.service.js';
import { executeRun } from '../services/tax-estimator/tax-param-ai-check.service.js';
import { runTenantJob } from '../services/tenant-portability/tenant-fence.js';
import { isDesktop } from '../desktop/profile.js';
import { db } from '../db/index.js';
import { sql } from 'drizzle-orm';

/**
 * U-05 E5b (tenant-delete-v1): a job of a company being deleted fails the attempt (the backend retries it later),
 * a job of a deleted company does nothing, and a running job is counted so the delete waits for it (runTenantJob).
 * The sets live in this process (the desktop's in-process worker); a separate worker process (the server's BullMQ
 * worker) sees them empty, so nothing changes there.
 */
async function tenantJob<T>(tenantId: string, fn: () => Promise<T>): Promise<void> {
  await runTenantJob(tenantId, fn);
}

/** The tenant of a report pack run (desktop only: a company delete runs there; the server path is unchanged). */
async function reportPackRunTenant(runId: string): Promise<string | null> {
  if (!isDesktop()) return null;
  const r = await db.execute(sql`SELECT tenant_id::text AS t FROM report_pack_runs WHERE id::text = ${runId}`);
  return (r.rows[0] as { t: string } | undefined)?.t ?? null;
}

export type JobHandlers = { readonly [N in JobName]: JobHandler<JobData[N]> };

export const JOB_HANDLERS: JobHandlers = {
  // Rasterize an uploaded document to page images and enqueue one extract
  // job per page.
  'doc-render': async (data) => {
    await tenantJob(data.tenantId, () => processRender(data.tenantId, data.jobId));
  },
  // One rendered page → local vision model → validate → persist or review.
  'doc-extract': async (data) => {
    await tenantJob(data.tenantId, () => processExtractPage(data.tenantId, data.jobId, data.pageNo));
  },
  // Bank / credit-card statement: detect → OCR → extract → reconcile,
  // updating the ai_jobs row the upload UI polls.
  'statement-parse': async (data) => {
    await tenantJob(data.tenantId, () => runStatementParseJob(data.tenantId, data.attachmentId, data.jobId));
  },
  // Bill-OCR pipeline for one uploaded vendor bill.
  'bill-capture': async (data) => {
    await tenantJob(data.tenantId, () => runBillCaptureJob(data.tenantId, data.captureId));
  },
  // One report_pack_runs row: render, merge, upload.
  'report-pack': async (data) => {
    const tenantId = await reportPackRunTenant(data.runId);
    if (tenantId) await tenantJob(tenantId, () => generateReportPackRun(data.runId));
    else await generateReportPackRun(data.runId);
  },
  // One tax_param_ai_check_runs row (Tax Estimator AI parameter check). Install-wide (no tenant: the run and its
  // audit rows belong to the install), so a company delete has nothing to fence here.
  'tax-param-ai-check': async (data) => {
    await executeRun(data.runId);
  },
};
