// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// audit_log.entity_id is a uuid column. Downloading and deleting a backup
// passed the file name there, so both answered 500 (the delete after it had
// removed the file).

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { auditLog, companies, tenants } from '../db/schema/index.js';
import { createBackup, deleteBackup, openBackupDownload } from './backup.service.js';

// Read when backup.service loads, and /data does not exist on a build server.
const backupDir = vi.hoisted(() => {
  const dir = `${process.env['RUNNER_TEMP'] ?? process.env['TEMP'] ?? '/tmp'}/backup-audit-${process.pid}`;
  process.env['BACKUP_DIR'] = dir;
  return dir;
});
afterAll(() => fs.rmSync(backupDir, { recursive: true, force: true }));

const tenantId = crypto.randomUUID();

beforeEach(async () => {
  await db.insert(tenants).values({ id: tenantId, name: 'Audit Co', slug: `audit-${tenantId.slice(0, 8)}` });
  await db.insert(companies).values({ tenantId, businessName: 'Audit Co' });
});
afterEach(async () => {
  await db.delete(auditLog).where(eq(auditLog.tenantId, tenantId));
  await db.delete(companies).where(eq(companies.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

describe('backup files', () => {
  it('download and delete work and are audited by file name', async () => {
    const { fileName, size } = await createBackup(tenantId, 'Correct-Horse-Battery-9!');
    const d = await openBackupDownload(tenantId, fileName);
    expect(d.size).toBe(size);
    await deleteBackup(tenantId, fileName);
    expect(fs.existsSync(d.filePath)).toBe(false);
    const rows = await db.select().from(auditLog).where(eq(auditLog.tenantId, tenantId));
    expect(JSON.stringify(rows.find((r) => r.entityType === 'backup_downloaded')?.afterData)).toContain(fileName);
    expect(JSON.stringify(rows.find((r) => r.entityType === 'backup' && r.action === 'delete')?.beforeData)).toContain(fileName);
  });
});
