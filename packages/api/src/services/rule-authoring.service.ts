// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Who may write a conditional rule at which tier. Shared by
// routes/conditional-rules.routes.ts and the MCP Practice tools.

import type { FirmRole, RuleScope } from '@kis-books/shared';
import { AppError } from '../utils/errors.js';
import * as featureFlagsService from './feature-flags.service.js';
import * as firmUsersService from './firm-users.service.js';
import * as tenantFirmAssignmentService from './tenant-firm-assignment.service.js';

export interface RuleFirmContext {
  firmId: string | null;
  firmRole: FirmRole | null;
  tieredEnabled: boolean;
}

/** The client's managing firm and the person's role in it; nulls while tiers are off, for a solo book or a non-member. */
export async function resolveRuleFirmContext(tenantId: string, userId: string, isSuperAdmin: boolean): Promise<RuleFirmContext> {
  const tieredEnabled = await featureFlagsService.isEnabled(tenantId, 'RULES_TIERED_V1').catch(() => false);
  if (!tieredEnabled) return { firmId: null, firmRole: null, tieredEnabled: false };
  const assignment = await tenantFirmAssignmentService.getActiveForTenant(tenantId);
  if (!assignment) return { firmId: null, firmRole: null, tieredEnabled: true };
  if (isSuperAdmin) return { firmId: assignment.firmId, firmRole: 'firm_admin', tieredEnabled: true };
  const role = await firmUsersService.getRoleForUser(assignment.firmId, userId);
  return { firmId: assignment.firmId, firmRole: role ?? null, tieredEnabled: true };
}

/**
 * Throws unless the caller can author rules at the given scope. The service's
 * create() also enforces the (scope, owner) shape; this answers a clean 403 first.
 */
export function assertCanAuthorScope(scope: RuleScope, ctx: { firmId: string | null; firmRole: FirmRole | null }): void {
  if (scope === 'tenant_user') return; // any practice-access user
  if (!ctx.firmId) throw AppError.notFound('This tenant is not managed by a firm');
  if (scope === 'tenant_firm') {
    if (ctx.firmRole !== 'firm_admin' && ctx.firmRole !== 'firm_staff') {
      throw AppError.forbidden('Firm staff or admin role required to author tenant_firm rules', 'NOT_FIRM_STAFF');
    }
    return;
  }
  // global_firm
  if (ctx.firmRole !== 'firm_admin') {
    throw AppError.forbidden('Firm admin role required to author global_firm rules', 'NOT_FIRM_ADMIN');
  }
}
