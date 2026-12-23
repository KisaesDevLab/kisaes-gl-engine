// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The owner-only company-admin gates, by engine mode.
 *
 * Three acts were made "company owner or super admin only" for the desktop
 * product: committing, undoing and verifying an import (U-263, U-264),
 * undoing a reconciliation (U-190), and moving the closing date or changing
 * its password from company settings (U-229). Desktop mode keeps those
 * rules.
 *
 * In server mode (MyBooks Online, CL_MODE unset) staff keep the rights they
 * had before those gates: firms there work their clients' books with staff
 * roles, and the owner role often belongs to the client. What still applies
 * on the server is everything the gates sat on top of:
 *   - imports: the router's staff-write check (no client users, no readonly);
 *   - reconciliation undo: the banking write permission of the router;
 *   - closing date and password from company settings: the company_settings
 *     update permission, and the closing date password when one is set.
 * The owner reset of a forgotten closing date password stays owner-only in
 * both modes. Since closing-date-editors-v1 and closing-password-editors-v1
 * the server-mode rule for moving the closing date (both routes) and for
 * setting, changing or clearing its password is canChangeClosingDate
 * (closing-password.service.ts): owner, super admin, the accountant role or
 * a firm admin of the managing firm; a bookkeeper may do neither. An AI connection (agent principal) is refused in both modes by
 * the callers' own checks; nothing here opens an act to it.
 */

import { isDesktop } from '../desktop/profile.js';

let forcedForTests: boolean | null = null;

/** True when the three gates above are owner or super admin only (desktop mode). */
export function ownerOnlyGates(): boolean {
  return forcedForTests ?? isDesktop();
}

/** Test hook: force the answer (true = desktop rule, false = server rule), or null to follow the engine mode again. */
export function _setOwnerOnlyGatesForTests(value: boolean | null): void {
  forcedForTests = value;
}
