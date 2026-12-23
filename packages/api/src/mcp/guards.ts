// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The declared guards of Practice tools, enforced by the dispatcher
// (server.ts) before a handler runs, and per client by across-clients.ts.
// MCP tools call services directly, so no route middleware runs for them:
// this is middleware/practice-access.ts for MCP, plus the AI consent check.

import type { ConsentCheckResult } from '../services/ai-consent.service.js';
import { checkCompanyAiOptIn } from '../services/ai-consent.service.js';
import { assertNoImportRunning } from '../services/imports/import-fence.js';
import { practiceFlagEnabled } from '../middleware/practice-access.js';
import { db } from '../db/index.js';
import { McpToolError, type McpClientContext, type ToolGuards } from './registry.js';

const CONSENT_REFUSALS: Record<NonNullable<ConsentCheckResult['reason']>, (company: string) => [code: string, message: string]> = {
  system_disabled: () => ['AI_SYSTEM_OFF', 'AI is turned off for this whole system, and Practice tools need it. A super admin can turn it on under Admin > AI.'],
  system_disclosure_not_accepted: () => ['AI_DISCLOSURE_NOT_ACCEPTED', 'The AI disclosure for this system has not been accepted yet, and Practice tools need it. A super admin can accept it under Admin > AI.'],
  company_not_opted_in: (c) => ['AI_NOT_OPTED_IN', `${c} has not agreed to AI use, and Practice tools need that. An owner can turn AI on in the company's AI settings.`],
  consent_stale: (c) => ['AI_CONSENT_STALE', `The AI disclosure changed since ${c} accepted it. An owner has to accept the current one in the company's AI settings.`],
  task_disabled: (c) => ['AI_TASK_OFF', `This AI task is turned off for ${c}. An owner can turn it on in the company's AI settings.`],
};

/**
 * Throws unless the caller may use a Practice tool in this client:
 * 1. not a client (portal) user, and not the read-only role;
 * 2. every declared feature flag is on;
 * 3. the declared roles and the tool's own check;
 * 4. AI consent: system switch, admin disclosure, this company's opt-in;
 * 5. for a change: no import is committing or undoing in this company (the
 *    fence companyContext puts in front of every REST write).
 */
export async function assertGuards(client: McpClientContext, userId: string, guards: ToolGuards, opts: { write: boolean }): Promise<void> {
  if (client.userType === 'client') throw new McpToolError('FEATURE_NOT_AVAILABLE', 'Feature not available');
  if (client.role === 'readonly') {
    throw new McpToolError('PRACTICE_STAFF_ONLY', `Your role in ${client.companyName} is read-only, and Practice is not open to it.`);
  }
  for (const flag of guards.flags) {
    if (!(await practiceFlagEnabled(client.tenantId, flag))) {
      throw new McpToolError('FEATURE_OFF', `This Practice feature (${flag}) is turned off for ${client.companyName}.`);
    }
  }
  if (guards.roles && !guards.roles.allow.includes(client.role) && !(guards.roles.superAdmin && client.isSuperAdmin)) {
    throw new McpToolError('ROLE_REQUIRED', `This needs the role ${guards.roles.allow.join(' or ')} in ${client.companyName}.`);
  }
  await guards.check?.(client, userId);
  const consent = await checkCompanyAiOptIn(client.tenantId, client.companyId);
  if (!consent.allowed) {
    const [code, message] = CONSENT_REFUSALS[consent.reason ?? 'company_not_opted_in'](client.companyName);
    throw new McpToolError(code, message);
  }
  if (opts.write) await assertNoImportRunning(db, client.tenantId, client.companyId);
}
