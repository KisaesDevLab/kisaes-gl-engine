// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { Request, Response, NextFunction } from 'express';
import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies, accountantCompanyExclusions } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { cachedAccess } from '../services/access-cache.js';
import { drainCounts } from '../desktop/maintenance.js';
import { assertNoImportRunning } from '../services/imports/import-fence.js';

// Extend Express Request with companyId
declare global {
  namespace Express {
    interface Request {
      companyId: string;
      /**
       * What companyContext() last resolved the company from (tenant, user,
       * requested company): a later run with the same inputs reuses
       * req.companyId; different inputs (a route checking another company)
       * resolve again.
       */
      companyContextKey?: string;
    }
  }
}

/**
 * Middleware that extracts and validates the active company from the X-Company-Id header.
 * Falls back to the first company for the tenant if no header is provided (backward compat).
 * Must be used AFTER the authenticate middleware.
 */
export async function companyContext(req: Request, _res: Response, next: NextFunction) {
  // Once per request for the same inputs (several routers share a mount,
  // five on /api/v1/reports, and each ran this again). The import fence
  // below uses baseUrl + path, the full path either way.
  const key = companyContextKey(req);
  if (req.companyContextKey === key) {
    next();
    return;
  }
  req.companyContextKey = undefined;
  req.companyId = await resolveRequestCompanyId(req);
  await assertNoImportRunningForRequest(req);
  req.companyContextKey = key;
  next();
}

function companyContextKey(req: Request): string {
  const requested = (req.headers['x-company-id'] as string | undefined)
    || (req.query['_company'] as string | undefined) || '';
  return `${req.tenantId ?? ''}|${req.userId ?? ''}|${requested}`;
}

/**
 * U-310 (imports-fence-v1): a book write (the maintenance drain's rule,
 * drainCounts: every POST/PUT/PATCH/DELETE but sign-in, the caller's own
 * settings, AI chat, document reading, reports and previews) to a company
 * with an import batch committing or undoing is 409 IMPORT_RUNNING, from
 * every caller. The imports routes are left to the batch service, which
 * answers IMPORT_BUSY (another commit or undo) or IMPORT_BATCH_NOT_DRAFT
 * (staging) itself. Reads are never refused.
 */
async function assertNoImportRunningForRequest(req: Request): Promise<void> {
  // companyContext is mounted per router and per route: req.path is relative to the mount.
  const path = `${req.baseUrl ?? ''}${req.path}`;
  if (!drainCounts(req.method, path) || IMPORTS_ROUTES.test(path)) return;
  await assertNoImportRunning(db, req.tenantId, req.companyId);
}

const IMPORTS_ROUTES = /^\/api\/v1\/imports(\/|$)/;

/**
 * U-310: the fence for the tenant-wide lists an import writes (accounts,
 * contacts, tags), whose create, import, merge and bulk routes take no
 * company: a write is 409 IMPORT_RUNNING while an import batch of any company
 * of the tenant is committing or undoing. Mount after authenticate.
 */
export async function importFenceForTenantLists(req: Request, _res: Response, next: NextFunction) {
  const path = `${req.baseUrl ?? ''}${req.path}`;
  if (req.tenantId && drainCounts(req.method, path)) await assertNoImportRunning(db, req.tenantId, null);
  next();
}

/**
 * The request's company exactly as companyContext picks it (X-Company-Id or
 * `_company`, else the tenant's first company the user is not excluded
 * from); throws as companyContext does. For checks that run before
 * companyContext (PR-A3: a person's X-CL-Action, bound in authenticate).
 */
export async function resolveRequestCompanyId(req: Request): Promise<string> {
  // Accept company ID from header or query param (direct-navigation PDF exports).
  const headerCompanyId = (req.headers['x-company-id'] as string | undefined)
    || (req.query['_company'] as string | undefined);
  // Remembered for a few seconds (services/access-cache.ts); a refusal is not.
  return cachedAccess(
    `company|${req.tenantId}|${req.userId ?? ''}|${req.isSuperAdmin ? 'sa' : ''}|${headerCompanyId ?? ''}`,
    () => lookUpCompanyId(req, headerCompanyId),
  );
}

/**
 * A company named somewhere other than the X-Company-Id header (a path
 * parameter or a form field) gets the header's test: it must belong to the
 * request's tenant and the user must not be excluded from it, else 403
 * "Company not found or access denied". Not cached: these are rare calls.
 */
export async function assertCompanyAccess(req: Request, companyId: string): Promise<string> {
  return lookUpCompanyId(req, companyId);
}

/**
 * The companies the request's user is excluded from
 * (accountant_company_exclusions); empty for a super admin. For lists and
 * records that span the tenant's companies (payroll import sessions): rows
 * of these companies are left out, or answered as not found.
 */
export async function excludedCompanyIds(req: Request): Promise<Set<string>> {
  if (req.isSuperAdmin || !req.userId) return new Set<string>();
  return new Set(
    (await db.select({ companyId: accountantCompanyExclusions.companyId })
      .from(accountantCompanyExclusions)
      .where(eq(accountantCompanyExclusions.userId, req.userId))
    ).map((e) => e.companyId),
  );
}

async function lookUpCompanyId(req: Request, headerCompanyId: string | undefined): Promise<string> {
  // Admin → "exclude this accountant from company X" (accountant_company_
  // exclusions). Historically this only filtered GET /company/list, so an
  // excluded user could still send X-Company-Id and work in the company.
  // Enforce it here, the one choke point every company-scoped router
  // passes through. Super-admins are never excluded.
  const excluded = await excludedCompanyIds(req);

  if (headerCompanyId) {
    // Validate it belongs to this tenant
    const company = await db.query.companies.findFirst({
      where: and(eq(companies.id, headerCompanyId), eq(companies.tenantId, req.tenantId)),
    });
    if (!company || excluded.has(company.id)) {
      throw AppError.forbidden('Company not found or access denied');
    }
    return company.id;
  } else {
    // Fallback: first company for the tenant the user is NOT excluded from
    // (backward compatibility for clients that don't send X-Company-Id).
    const candidates = await db.query.companies.findMany({
      where: eq(companies.tenantId, req.tenantId),
      orderBy: (c, { asc }) => [asc(c.createdAt)],
    });
    const company = candidates.find((c) => !excluded.has(c.id));
    if (!company) {
      throw AppError.notFound('No company found for this account');
    }
    return company.id;
  }
}
