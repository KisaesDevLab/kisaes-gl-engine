// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// First-boot tax-code import: a shipped year with no version is imported
// once; a year that already has any version (shipped or an administrator's
// own file) is never touched.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { taxCodes, taxCodeSeedVersions } from '../../db/schema/index.js';
import { importShippedTaxCodesIfMissing, SHIPPED_TAX_CODE_SEEDS_DIR } from './tax-code-bootstrap.service.js';
import { latestVersionForYear } from './tax-code-seed.service.js';

// Isolated years so the suite never collides with real seed data.
const NEW_YEAR = 2097;
const ADMIN_YEAR = 2098;
let dir: string;

async function cleanYear(taxYear: number) {
  const versions = await db.select().from(taxCodeSeedVersions).where(eq(taxCodeSeedVersions.taxYear, taxYear));
  for (const v of versions) {
    await db.delete(taxCodes).where(eq(taxCodes.versionId, v.id));
    await db.delete(taxCodeSeedVersions).where(eq(taxCodeSeedVersions.id, v.id));
  }
}

beforeAll(async () => {
  await cleanYear(NEW_YEAR);
  await cleanYear(ADMIN_YEAR);
  dir = mkdtempSync(join(tmpdir(), 'tax-codes-'));
  for (const y of [NEW_YEAR, ADMIN_YEAR]) {
    mkdirSync(join(dir, String(y)));
    copyFileSync(join(SHIPPED_TAX_CODE_SEEDS_DIR, '2025', 'tax-codes.xlsx'), join(dir, String(y), 'tax-codes.xlsx'));
  }
  mkdirSync(join(dir, 'notes'));
});

afterAll(async () => {
  await cleanYear(NEW_YEAR);
  await cleanYear(ADMIN_YEAR);
  rmSync(dir, { recursive: true, force: true });
});

describe('importShippedTaxCodesIfMissing', () => {
  it('imports a shipped year that has no version, once', async () => {
    // An administrator already imported their own version for ADMIN_YEAR.
    await db.insert(taxCodeSeedVersions).values({
      taxYear: ADMIN_YEAR, version: 1, label: 'Admin file', sourceFileHash: 'admin-own-file', rowCount: 0,
    });

    const first = await importShippedTaxCodesIfMissing(dir);
    expect(first.imported.map((y) => y.taxYear)).toEqual([NEW_YEAR]);
    expect(first.imported[0]!.rowCount).toBeGreaterThan(700);
    expect(first.skipped).toEqual([ADMIN_YEAR]);

    const admin = await latestVersionForYear(ADMIN_YEAR);
    expect(admin?.label).toBe('Admin file');
    expect(admin?.version).toBe(1);

    const second = await importShippedTaxCodesIfMissing(dir);
    expect(second.imported).toEqual([]);
    expect(second.skipped).toEqual([NEW_YEAR, ADMIN_YEAR]);
    expect((await latestVersionForYear(NEW_YEAR))?.version).toBe(1);
  });

  it('does nothing when the seeds folder is absent', async () => {
    expect(await importShippedTaxCodesIfMissing(join(dir, 'missing'))).toEqual({ imported: [], skipped: [] });
  });
});
