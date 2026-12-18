// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// After a restore, entering the recovery key lets waiting documents go and
// re-encrypts 2FA secrets. The restore's verdict must follow: no stale
// "waiting" or "locked out" warning, and no "with issues" when nothing else was wrong.

import { describe, it, expect, beforeAll } from 'vitest';
import type { MissingFiles } from '../services/restore-files.js';

let mod: typeof import('./setup.routes.js');
beforeAll(async () => { mod = await import('./setup.routes.js'); });

const none: MissingFiles = { perTable: {}, total: 0, unchecked: 0, samples: [] };
const waiting3: MissingFiles = { perTable: { attachments: 3 }, total: 3, unchecked: 0, samples: [] };
const WAIT = '3 document(s) could not be put in their storage yet. They are safe on this server and are tried again every hour, and when you enter the recovery key';
const TFA = '1 user(s) with authenticator-app 2FA cannot sign in until their secrets are re-encrypted — including super admin a@x.test. Enter your original recovery key below before going to the login page.';
const OTHER = 'The old server had settings this one lacks';

function result(rowsComplete: boolean): Record<string, unknown> {
  return {
    success: true,
    partial: true,
    message: 'Restore completed with ISSUES — not everything came back. Review the report below before relying on this data.',
    completeMessage: 'System restored successfully (new host — new recovery key issued)',
    rowsComplete,
    finalization: { ok: true },
    files: { perTable: {}, unknownEntries: 0, readErrors: 0, waiting: 3, sampleErrors: [], missing: waiting3, fullBackup: true, checkFailed: false },
    fileWarnings: [WAIT],
    tfaWarning: TFA,
    warnings: [OTHER, WAIT, TFA],
  };
}

describe('the restore verdict after the recovery key', () => {
  it('clears the waiting and 2FA warnings and the "with issues" message once everything went', () => {
    const out = mod.rebuiltOutcome(result(true), 0, none, []);
    expect(out['warnings']).toEqual([OTHER]);
    expect(out['partial']).toBe(false);
    expect(out['message']).toBe('System restored successfully (new host — new recovery key issued)');
    expect((out['files'] as { waiting: number }).waiting).toBe(0);
  });

  it('keeps "with issues" when rows were not all restored', () => {
    const out = mod.rebuiltOutcome(result(false), 0, none, []);
    expect(out['partial']).toBe(true);
    expect(String(out['message'])).toMatch(/ISSUES/);
  });

  it('updates the count when some documents still wait, and keeps a user still locked out', () => {
    const missing1: MissingFiles = { ...waiting3, perTable: { attachments: 1 }, total: 1 };
    const out = mod.rebuiltOutcome(result(true), 1, missing1, [{ email: 'a@x.test', isSuperAdmin: true }]);
    expect(out['warnings']).toEqual([OTHER, '1 document(s) could not be put in their storage yet. They are safe on this server and are tried again every hour, and when you enter the recovery key', TFA]);
    expect(out['partial']).toBe(true);
  });

  it('only updates the count for a result that did not keep its file warnings', () => {
    const old = result(true);
    delete old['fileWarnings'];
    const out = mod.rebuiltOutcome(old, 0, none, []);
    expect(Object.keys(out)).toEqual(['files']);
    expect((out['files'] as { waiting: number }).waiting).toBe(0);
  });
});
