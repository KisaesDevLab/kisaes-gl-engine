// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { Request, Response, NextFunction } from 'express';
import type { PracticeFeatureFlagKey } from '@kis-books/shared';
import { AppError } from '../utils/errors.js';
import * as featureFlagsService from '../services/feature-flags.service.js';
import { resolveReviewMode } from '../services/suggestion-review-mode.service.js';
import { isDesktop } from '../desktop/profile.js';
import { withAcceptCheck } from './accept-check.js';

/**
 * Flags the desktop deployment does not check (feed-accept-v1, U-170,
 * Q-P26d): the owner's own bank rules are part of the desktop app, also in
 * a company restored from an older archive whose flag row is off. Keyed off
 * the deployment (isDesktop()), never a tenant setting; the client and
 * readonly checks still apply.
 */
const DESKTOP_ALWAYS_ON: readonly PracticeFeatureFlagKey[] = ['CONDITIONAL_RULES_V1'];

// Shared gate for every /api/v1/practice/* router. Three checks in
// one middleware so the routes stay terse and the policy lives in
// one place:
//   1. user_type !== 'client' — clients have a separate /portal API
//      surface (Phase 4) and must never reach Practice endpoints
//      even with a bookkeeper role.
//   2. role !== 'readonly' — readonly accounts see no Practice
//      surface at all.
//   3. tenant flag enabled — operator-controlled rollout.
//
// Mount AFTER `authenticate` so req.userType / req.userRole / req.tenantId
// are populated.
export function requirePracticeAccess(flag: PracticeFeatureFlagKey) {
  const guard = async (req: Request, _res: Response, next: NextFunction) => {
    if (req.userType === 'client') {
      // Pretend the surface doesn't exist rather than 403 — clients
      // shouldn't even know Practice routes exist.
      throw AppError.notFound('Feature not available');
    }
    if (req.userRole === 'readonly') {
      throw AppError.forbidden('Insufficient role');
    }
    if (!(await practiceFlagEnabled(req.tenantId, flag))) {
      throw AppError.notFound('Feature not available');
    }
    next();
  };
  // mcp-accept-guard-v2: the same three checks for a person accepting a proposal step on a Practice route.
  return withAcceptCheck(guard, async (req) => practiceAccessAllowed(req, flag));
}

/** Whether a Practice flag is on for a tenant (also read by mcp/guards.ts). */
export async function practiceFlagEnabled(tenantId: string, flag: PracticeFeatureFlagKey): Promise<boolean> {
  return (isDesktop() && DESKTOP_ALWAYS_ON.includes(flag)) || featureFlagsService.isEnabled(tenantId, flag);
}

/** requirePracticeAccess's rule as a yes/no (not a client, not read-only, the flag on). */
export async function practiceAccessAllowed(req: Request, flag: PracticeFeatureFlagKey): Promise<boolean> {
  if (req.userType === 'client' || req.userRole === 'readonly') return false;
  return practiceFlagEnabled(req.tenantId, flag);
}

// Suggestion REVIEW gate for /practice/uncategorized. Tenant users who are
// not staff of the firm managing the books (or not the owner of self-managed
// books) may only SUGGEST categories from Banking → Uncategorized; approving,
// rejecting, clearing suspense and posting to suspense are reserved for
// reviewers. Mount after requirePracticeAccess. See
// services/suggestion-review-mode.service.ts for the rule.
export async function requireSuggestionReviewer(req: Request, _res: Response, next: NextFunction) {
  await assertSuggestionReviewer(req.tenantId, req.userId, req.userRole, !!req.isSuperAdmin);
  next();
}

/** requireSuggestionReviewer's rule without a request (also used by the MCP Practice tools). */
export async function assertSuggestionReviewer(
  tenantId: string, userId: string, userRole: string | undefined, isSuperAdmin: boolean,
): Promise<void> {
  const m = await resolveReviewMode(tenantId, userId, userRole, isSuperAdmin);
  if (!m.canReview) {
    throw AppError.forbidden(
      m.managedByFirm
        ? `Only ${m.firmName ?? 'your accounting firm'} can approve categories for this company. Suggest a category from Banking → Uncategorized instead.`
        : 'Only an owner can approve categories here. Suggest a category from Banking → Uncategorized instead.',
      'SUGGEST_ONLY_MODE',
    );
  }
}
