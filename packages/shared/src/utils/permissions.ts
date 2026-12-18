// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { AccessLevel, PermissionAction, ResourceDef } from '../types/permissions.js';
import {
  PERMISSION_RESOURCES,
  getResourceDef,
  type ResourceKey,
  type PermissionMap,
  type EffectivePermissions,
} from '../constants/permissions.js';

// Pure authorization core — no DB, no request. Copied in spirit from
// `filterPracticeNav` so both the API guards and the web UI derive
// access identically and the whole thing is unit-testable without a
// server. Backend enforcement is authoritative; the UI uses the same
// functions only to hide what the server would reject.

// Cap a level to what a resource actually supports: read-only
// resources (writable=false) can never be `full`.
function cap(level: AccessLevel, writable: boolean): AccessLevel {
  if (!writable && level === 'full') return 'view';
  return level;
}

// Does `perms` permit `action` on `resource`?
//   read            → view | full
//   create/update/delete → full
export function can(
  perms: Partial<Record<ResourceKey, AccessLevel>> | undefined | null,
  resource: ResourceKey,
  action: PermissionAction,
): boolean {
  const level = perms?.[resource] ?? 'none';
  if (action === 'read') return level === 'view' || level === 'full';
  return level === 'full';
}

export interface ResolvePermissionsInput {
  role: string | undefined | null;
  userType?: 'staff' | 'client' | undefined;
  isSuperAdmin?: boolean;
  // Whether a `user_permissions` row exists for this (tenant, user).
  // Absence is what keeps a legacy bookkeeper at full access.
  hasPermissionRow?: boolean;
  // The assigned template's permission map (bookkeeper only).
  templateMap?: PermissionMap | null;
  // Per-user overrides layered on top of the template (bookkeeper only;
  // for an agent principal also read for `elevated` resources, any role).
  overrides?: PermissionMap | null;
  // An agent principal (an AI / MCP connection, users.user_type 'agent'):
  // agent-sensitive-accounts-v1. Absent or false for every person.
  isAgent?: boolean;
}

// Role defaults. `elevated` resources (U-33 sensitive accounts) are granted
// by default only when `withElevated` is true (super admin, owner,
// accountant, and a bookkeeper with no permission row since
// sensitive-accounts-grant-v1); everyone else resolves them to `none` until a
// template or override grants them. The template path below never consults
// `elevated`: a template or override that lists the key grants it.
function fillAll(level: AccessLevel, withElevated: boolean): EffectivePermissions {
  const out = {} as EffectivePermissions;
  for (const r of PERMISSION_RESOURCES as readonly ResourceDef[]) {
    out[r.key as ResourceKey] = r.elevated && !withElevated ? 'none' : cap(level, r.writable);
  }
  return out;
}

// Resolve a concrete access level for every resource. This is the one
// place the role→permission policy lives.
//
//   super-admin / owner / accountant → full (capped per resource)
//   readonly                         → view (elevated: none)
//   bookkeeper, no permission row     → full (legacy, no regression; elevated
//                                       included since sensitive-accounts-grant-v1)
//   customizable + permission row     → template ?? none, then overrides
//   unknown / missing role            → none (deny-by-default)
//
// "Customizable" principals are bookkeepers AND every external (client)
// user — both resolve from an assigned template + overrides once a
// `user_permissions` row exists (see isCustomizablePrincipal). Absent a
// row they fall through to their role defaults, which preserves both the
// legacy bookkeeper full-access behavior and a client owner's full ledger.
export function resolveEffectivePermissions(input: ResolvePermissionsInput): EffectivePermissions {
  const out = resolveForPrincipal(input);
  if (input.isAgent) {
    // agent-sensitive-accounts-v1 (ClientLedger P37 M4): an agent principal
    // never holds an `elevated` resource (sensitive accounts) by default — not
    // from its role (bookkeeper with no row, accountant, legacy owner), not
    // from a template. Only an explicit per-user override grants it, and never
    // above what the principal would resolve to anyway.
    for (const r of PERMISSION_RESOURCES as readonly ResourceDef[]) {
      if (!r.elevated) continue;
      const key = r.key as ResourceKey;
      const granted = input.overrides?.[key];
      out[key] = granted && granted !== 'none' && out[key] !== 'none' ? cap(granted, r.writable) : 'none';
    }
  }
  return out;
}

function resolveForPrincipal(input: ResolvePermissionsInput): EffectivePermissions {
  const { role, userType, isSuperAdmin, hasPermissionRow, templateMap, overrides } = input;

  if (isSuperAdmin) return fillAll('full', true);

  // Template-driven path: a bookkeeper or external client user who has been
  // given a permission row resolves entirely from template + overrides.
  // For a client this is how an owner tailors an external user's access;
  // the client's nominal role only supplies the pre-permission baseline
  // (the switch below) until that row exists.
  if (isCustomizablePrincipal(role, userType) && hasPermissionRow) {
    const out = {} as EffectivePermissions;
    const explicit = (key: ResourceKey): AccessLevel | undefined => overrides?.[key] ?? templateMap?.[key];
    for (const r of PERMISSION_RESOURCES as readonly ResourceDef[]) {
      const key = r.key as ResourceKey;
      // U-227: a key the template and overrides leave out takes its
      // parent's level (one step; parents never inherit).
      const parent = r.inheritsFrom as ResourceKey | undefined;
      const level: AccessLevel = explicit(key) ?? (parent ? explicit(parent) : undefined) ?? 'none';
      out[key] = cap(level, r.writable);
    }
    return out;
  }

  // Role defaults (no permission row, or a non-customizable principal).
  // Note: `userType === 'client'` is intentionally NOT forced to `none`
  // here — a client with no row resolves by role like anyone else, so a
  // client owner keeps full ledger access.
  switch (role) {
    case 'owner':
    case 'accountant':
      return fillAll('full', true);
    case 'readonly':
      return fillAll('view', false);
    case 'bookkeeper':
      // Legacy compatibility: a bookkeeper who has never been given a
      // permission row keeps full access. Since sensitive-accounts-grant-v1
      // (owner decision 2026-11-17) that includes elevated resources: the
      // built-in Bookkeeper sees sensitive accounts. A restricted bookkeeper
      // (one with a permission row) sees them only when the template or an
      // override lists `sensitive_accounts`.
      return fillAll('full', true);
    default:
      return fillAll('none', false);
  }
}

// Convenience: is this role one whose access can be tailored via
// templates/overrides? Only bookkeeper, per the locked decision.
export function isCustomizableRole(role: string | undefined | null): boolean {
  return role === 'bookkeeper';
}

// A principal whose effective access is tailored via templates/overrides
// rather than derived purely from role: bookkeepers, and every external
// (client) user. Both consult the `user_permissions` table at enforcement
// time. This is what lets an owner apply granular permissions to an
// invited external user regardless of the nominal tenant role.
export function isCustomizablePrincipal(
  role: string | undefined | null,
  userType?: 'staff' | 'client' | undefined | null,
): boolean {
  return role === 'bookkeeper' || userType === 'client';
}

export { getResourceDef };
