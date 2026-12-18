// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * SIMPLE_MODE_POLICY (U-349, simple-mode-policy-env-v1): how a desktop host
 * registers its Simple Mode policy (simple-mode-policy-v1). A server host
 * (MyBooks Online) registers its policy in code before it loads the engine;
 * a desktop host only launches the engine executable, so it passes the
 * policy as JSON in this variable instead:
 *
 *   {"exempt":[...],"blocked":[...],"edits":"block"|"allow","reports":[...]|null}
 *
 * Read only in desktop mode, by bootstrap's startDesktop(), before the
 * preflight. Unset (or blank): nothing changes, so a policy registered
 * earlier in code stays. A value that is not exactly that shape (bad JSON,
 * a missing or extra key, an unknown exempt or blocked kind) is a fatal
 * SIMPLE_MODE_POLICY_INVALID (exit 78): the engine never runs restricting
 * nobody when the host asked it to restrict someone.
 *
 * Env-free apart from the variable itself (no config/env.ts, no db).
 */

import { z } from 'zod';
import { SIMPLE_MODE_EXEMPTIONS, SIMPLE_MODE_KINDS, type SimpleModePolicy } from '@kis-books/shared';
import { registerSimpleModePolicy } from '../services/simple-mode/policy.js';
import { DesktopConfigError } from './profile.js';

export const SIMPLE_MODE_POLICY_ENV = 'SIMPLE_MODE_POLICY';
export const SIMPLE_MODE_POLICY_INVALID = 'SIMPLE_MODE_POLICY_INVALID';

const policySchema = z
  .object({
    exempt: z.array(z.enum(SIMPLE_MODE_EXEMPTIONS)),
    blocked: z.array(z.enum(SIMPLE_MODE_KINDS)),
    edits: z.enum(['block', 'allow']),
    reports: z.array(z.string().trim().min(1)).nullable(),
  })
  .strict();

function invalid(detail: string): DesktopConfigError {
  return new DesktopConfigError(SIMPLE_MODE_POLICY_INVALID, `${SIMPLE_MODE_POLICY_ENV} is invalid: ${detail}`);
}

/**
 * Parse the variable's value. Unset or blank: null (no policy given).
 * Anything else must be a valid policy, or this throws DesktopConfigError.
 */
export function parseSimpleModePolicyEnv(raw: string | undefined): SimpleModePolicy | null {
  if (raw === undefined || raw.trim() === '') return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw invalid('not valid JSON.');
  }
  const parsed = policySchema.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join('.') : '(root)'}: ${i.message}`)
      .join('; ');
    throw invalid(`${detail}. Expected {"exempt":[...],"blocked":[...],"edits":"block"|"allow","reports":[...]|null}.`);
  }
  return parsed.data;
}

/**
 * Register the policy from `env` when the engine runs in desktop mode and the
 * variable is set. Otherwise does nothing: never resets or replaces a policy
 * a host registered in code. Returns whether a policy was registered.
 */
export function applySimpleModePolicyFromEnv(env: NodeJS.ProcessEnv, desktop: boolean): boolean {
  if (!desktop) return false;
  const policy = parseSimpleModePolicyEnv(env[SIMPLE_MODE_POLICY_ENV]);
  if (policy === null) return false;
  registerSimpleModePolicy(policy);
  return true;
}
