// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// First-boot import of the shipped tax-code crosswalk.
//
// Tax codes are global reference data. Until a super-admin imported the
// seed file (Admin → Tax Codes, or `npm run seed:tax-codes`), a new
// install had none, so Trial Balance → Tax Mapping refused to load
// (TB_SEED_INVALID). On startup, every tax year shipped under
// db/seeds/tax-codes/<year>/tax-codes.xlsx that has NO version yet is
// imported. A year that already has any version — the shipped file or an
// administrator's own import — is left alone, so this never overwrites or
// stacks a version on top of an operator's choice.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importSeed, latestVersionForYear } from './tax-code-seed.service.js';

export const SHIPPED_TAX_CODE_SEEDS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'seeds', 'tax-codes');

export interface TaxCodeBootstrapResult {
  imported: Array<{ taxYear: number; version: number; rowCount: number }>;
  skipped: number[];
}

export async function importShippedTaxCodesIfMissing(seedsDir: string = SHIPPED_TAX_CODE_SEEDS_DIR): Promise<TaxCodeBootstrapResult> {
  const result: TaxCodeBootstrapResult = { imported: [], skipped: [] };
  if (!existsSync(seedsDir)) return result;
  const years = readdirSync(seedsDir)
    .filter((d) => /^\d{4}$/.test(d) && existsSync(join(seedsDir, d, 'tax-codes.xlsx')))
    .map(Number)
    .sort((a, b) => a - b);
  for (const taxYear of years) {
    if (await latestVersionForYear(taxYear)) {
      result.skipped.push(taxYear);
      continue;
    }
    const buffer = readFileSync(join(seedsDir, String(taxYear), 'tax-codes.xlsx'));
    const r = await importSeed({ taxYear, label: `Seed file ${taxYear} (first boot)`, buffer, dryRun: false });
    if (!r.unchanged && !r.dryRun) result.imported.push({ taxYear, version: r.version, rowCount: r.rowCount });
  }
  return result;
}
