// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { SIMPLE_MODE_DEFAULT_POLICY, SIMPLE_MODE_KINDS, type SimpleModePolicy } from '@kis-books/shared';

/**
 * The host's Simple Mode policy (U-344, simple-mode-policy-v1). MyBooks
 * Online and ClientLedger restrict different callers and kinds, so the
 * engine only carries the mechanism: the host registers its policy at
 * startup (as registerAuthExtension). Nothing registered: the default,
 * which refuses nothing.
 */
let registered: SimpleModePolicy = SIMPLE_MODE_DEFAULT_POLICY;

export function registerSimpleModePolicy(policy: SimpleModePolicy): void {
  const unknown = policy.blocked.filter((k) => !(SIMPLE_MODE_KINDS as readonly string[]).includes(k));
  if (unknown.length > 0) throw new Error(`simple mode policy: unknown kinds ${unknown.join(', ')}`);
  registered = {
    exempt: [...policy.exempt],
    blocked: [...policy.blocked],
    edits: policy.edits,
    reports: policy.reports === null ? null : policy.reports.map((r) => r.toLowerCase()),
  };
}

export function getSimpleModePolicy(): SimpleModePolicy {
  return registered;
}

export function _resetSimpleModePolicyForTests(): void {
  registered = SIMPLE_MODE_DEFAULT_POLICY;
}
