// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Background DR bundle: the job is the dr_bundle backup_runs row. It builds
// to the end in the background, lists its parts, allows one build at a time,
// and does not stay "running" after a restart cut it off.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { backupRuns } from '../db/schema/index.js';

const PASSPHRASE = 'correct horse battery staple';
let tmpBackupDir: string;
const ENV_KEYS = ['BACKUP_DIR', 'UPLOAD_DIR', 'DATA_DIR'] as const;
const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const createdRuns: string[] = [];
const tenantId = crypto.randomUUID();

beforeAll(async () => {
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k];
  tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-bundle-job-test-'));
  // Every folder the bundle reads or writes stays inside the tmp dir: the
  // bundle sweeps the uploads folder, which defaults to /data/uploads.
  for (const [k, sub] of [['BACKUP_DIR', 'backups'], ['UPLOAD_DIR', 'uploads'], ['DATA_DIR', 'data']] as const) {
    fs.mkdirSync(path.join(tmpBackupDir, sub), { recursive: true });
    process.env[k] = path.join(tmpBackupDir, sub);
  }
  fs.writeFileSync(path.join(tmpBackupDir, 'uploads', 'note.txt'), 'attachment');
  // The system backup's audit row is written under the first company.
  await db.execute(sql`INSERT INTO tenants (id, name, slug) VALUES (${tenantId}, 'DR Job Test', ${'dr-job-' + tenantId.slice(0, 8)})`);
});

afterAll(async () => {
  if (createdRuns.length > 0) await db.delete(backupRuns).where(inArray(backupRuns.id, createdRuns));
  await db.execute(sql`DELETE FROM audit_log WHERE tenant_id = ${tenantId}`);
  await db.execute(sql`DELETE FROM tenants WHERE id = ${tenantId}`);
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = originalEnv[k];
  }
  fs.rmSync(tmpBackupDir, { recursive: true, force: true });
});

async function insertRun(kind: string, startedAt: Date): Promise<string> {
  const [row] = await db.insert(backupRuns)
    .values({ kind, trigger: 'manual', status: 'running', startedAt })
    .returning({ id: backupRuns.id });
  createdRuns.push(row!.id);
  return row!.id;
}

async function waitUntilDone(jobId: string) {
  const { getDrBundleJob } = await import('./dr-bundle-job.service.js');
  for (let i = 0; i < 600; i++) {
    const view = await getDrBundleJob(jobId);
    if (view.status !== 'running') return view;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('bundle job did not finish');
}

describe('DR bundle job', () => {
  it('returns at once, builds in the background, then lists its parts', async () => {
    // Import AFTER BACKUP_DIR points at the tmp dir (module reads env at load).
    const { startDrBundleJob, getDrBundleJob } = await import('./dr-bundle-job.service.js');
    const { jobId } = await startDrBundleJob(PASSPHRASE, undefined);
    createdRuns.push(jobId);

    const first = await getDrBundleJob(jobId);
    expect(first.status).toBe('running');
    expect(first.parts).toEqual([]);

    const done = await waitUntilDone(jobId);
    expect(['success', 'partial']).toContain(done.status);
    expect(done.error).toBeNull();
    expect(done.parts.length).toBeGreaterThan(0);
    let total = 0;
    for (const part of done.parts) {
      const onDisk = path.join(tmpBackupDir, 'backups', '_system', part.fileName);
      expect(fs.statSync(onDisk).size).toBe(part.size);
      total += part.size;
    }
    expect(done.sizeBytes).toBe(total);

    const [row] = await db.select().from(backupRuns).where(eq(backupRuns.id, jobId));
    expect(row!.kind).toBe('dr_bundle');
    expect(row!.trigger).toBe('manual');
  });

  it('allows one bundle at a time: a second start is a 409 naming the running job', async () => {
    const { startDrBundleJob } = await import('./dr-bundle-job.service.js');
    // Started after this process: a live build (on this server, by definition).
    const runningId = await insertRun('dr_bundle', new Date(Date.now() + 1000));
    await expect(startDrBundleJob(PASSPHRASE, undefined)).rejects.toMatchObject({
      statusCode: 409,
      code: 'DR_BUNDLE_RUNNING',
      details: { jobId: runningId },
    });
    await db.update(backupRuns).set({ status: 'failed' }).where(eq(backupRuns.id, runningId));
  });

  it('marks a build cut off by a restart failed instead of leaving it running', async () => {
    const { getDrBundleJob, DR_BUNDLE_INTERRUPTED } = await import('./dr-bundle-job.service.js');
    // Began before this process started and is not one of its jobs.
    const orphanId = await insertRun('dr_bundle', new Date(Date.now() - 60 * 60 * 1000));
    const view = await getDrBundleJob(orphanId);
    expect(view.status).toBe('failed');
    expect(view.error).toBe(DR_BUNDLE_INTERRUPTED);
    expect(view.parts).toEqual([]);
  });

  it('an orphaned build does not block a new one', async () => {
    const { startDrBundleJob, DR_BUNDLE_INTERRUPTED } = await import('./dr-bundle-job.service.js');
    const orphanId = await insertRun('dr_bundle', new Date(Date.now() - 60 * 60 * 1000));
    const { jobId } = await startDrBundleJob(PASSPHRASE, undefined);
    createdRuns.push(jobId);
    const [orphan] = await db.select().from(backupRuns).where(eq(backupRuns.id, orphanId));
    expect(orphan!.status).toBe('failed');
    expect(orphan!.error).toBe(DR_BUNDLE_INTERRUPTED);
    await waitUntilDone(jobId);
  });

  it('only looks up dr_bundle runs', async () => {
    const { getDrBundleJob } = await import('./dr-bundle-job.service.js');
    const otherId = await insertRun('system_backup', new Date());
    await expect(getDrBundleJob(otherId)).rejects.toMatchObject({ statusCode: 404 });
    await db.update(backupRuns).set({ status: 'failed' }).where(eq(backupRuns.id, otherId));
  });
});
