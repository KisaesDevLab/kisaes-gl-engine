// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Permissions of the document drafts routes (U-92, document-drafts-v1).
// A draft becomes a bill, a check or an expense, so it is guarded by the
// permission of what it becomes:
//   bill (and unknown)            -> bills
//   statement (vendor statement, label only, U-94) -> bills
//   check                         -> checks
//   card_charge, cash_expense     -> transactions
// Reading drafts and vendor layouts needs view access to any of the three.
// The keyed routes (create, convert) check the kind named in the body here,
// ahead of idempotent(), so a replay is checked too (the pattern of
// ap-document-permission.ts).

import type { Request, Response, NextFunction } from 'express';
import { sql } from 'drizzle-orm';
import {
  can, DOCUMENT_CONVERT_KINDS, DOCUMENT_DRAFT_KINDS, type DocumentDraftKind, type PermissionAction, type ResourceKey,
} from '@kis-books/shared';
import { db } from '../db/index.js';
import { resolvePermissionsForRequest } from './permission.js';
import { resourceOfKind, resourceOfTarget } from '../services/document-draft.service.js';
import * as featureFlags from '../services/feature-flags.service.js';
import { AppError } from '../utils/errors.js';
import { withAcceptCheck, referencedCreateBody, isStepRef } from './accept-check.js';

const DOCUMENT_RESOURCES = ['bills', 'checks', 'transactions'] as const;

function denied(): AppError {
  return AppError.forbidden('You do not have permission for this feature', 'PERMISSION_DENIED');
}

/** View (GET) or full (other methods) access to any of bills, checks, transactions. */
export function requireAnyDocumentResource(action?: PermissionAction) {
  const actionOf = (method: string): PermissionAction =>
    action ?? (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'update');
  const allowed = async (req: Request, method: string) => {
    const perms = await resolvePermissionsForRequest(req);
    return DOCUMENT_RESOURCES.some((r) => can(perms, r, actionOf(method)));
  };
  return withAcceptCheck(async (req: Request, _res: Response, next: NextFunction) => {
    if (!(await allowed(req, req.method))) throw denied();
    next();
  }, async (req, step) => allowed(req, step.method));
}

/** Whether the request may change a draft of `kind`. */
export async function canChangeKind(req: Request, kind: DocumentDraftKind): Promise<boolean> {
  return can(await resolvePermissionsForRequest(req), resourceOfKind(kind), 'update');
}

/**
 * POST /document-drafts: full access to the resource of `kindHint`
 * (unknown or absent -> bills). An unknown value is left to validation.
 */
function createKindOf(body: unknown): DocumentDraftKind {
  const hint = (body as { kindHint?: unknown } | null | undefined)?.kindHint;
  return typeof hint === 'string' && (DOCUMENT_DRAFT_KINDS as readonly string[]).includes(hint) ? hint as DocumentDraftKind : 'unknown';
}

export const requireCreateKindPermission = withAcceptCheck(async (req: Request, _res: Response, next: NextFunction) => {
  if (!(await canChangeKind(req, createKindOf(req.body)))) throw denied();
  next();
}, async (req, step) => step.bodyOk && canChangeKind(req, createKindOf(step.body)));

/**
 * PUT /document-drafts/:id (U-300): full access to the draft's current
 * kind and, when the body changes it, to the new kind, checked ahead of
 * idempotent() so a replay is checked too (the service checks again on the
 * locked row). A missing draft is left to the service (404).
 */
async function storedDraftKind(req: Request, id: string): Promise<DocumentDraftKind | undefined> {
  if (!UUID_RE.test(id) || !req.companyId) return undefined;
  const r = await db.execute(sql`SELECT kind FROM document_drafts
    WHERE tenant_id = ${req.tenantId} AND company_id = ${req.companyId} AND id = ${id} LIMIT 1`);
  return (r.rows[0] as { kind: DocumentDraftKind } | undefined)?.kind;
}

async function newKindAllowed(req: Request, body: unknown): Promise<boolean> {
  const next_ = (body as { kind?: unknown } | null | undefined)?.kind;
  return !(typeof next_ === 'string' && (DOCUMENT_DRAFT_KINDS as readonly string[]).includes(next_))
    || canChangeKind(req, next_ as DocumentDraftKind);
}

export const requireUpdateKindPermission = withAcceptCheck(async (req: Request, _res: Response, next: NextFunction) => {
  const kind = await storedDraftKind(req, req.params['id'] ?? '');
  if (kind && !(await canChangeKind(req, kind))) throw denied();
  if (!(await newKindAllowed(req, req.body))) throw denied();
  next();
}, async (req, step) => {
  // mcp-accept-guard-v2: a draft made earlier in the same change has the kind its create named (that create's rule).
  if (!step.bodyOk) return false;
  let kind: DocumentDraftKind | undefined;
  if (isStepRef(step)) {
    const created = referencedCreateBody(step, 'POST /api/v1/document-drafts');
    if (created === null) return false;
    kind = createKindOf(created);
  } else {
    kind = await storedDraftKind(req, step.params['id'] ?? '');
  }
  if (kind && !(await canChangeKind(req, kind))) return false;
  return newKindAllowed(req, step.body);
});

/** Whether the request may change a transaction of permission resource `resource`. */
export async function canChangeResource(req: Request, resource: ResourceKey): Promise<boolean> {
  return can(await resolvePermissionsForRequest(req), resource, 'update');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether the request may file a document on a transaction of `txnType`
 * (U-95 review L-1): an adjusting journal entry (`aje`) belongs to the
 * Trial Balance module, which client users and tenants with
 * TRIAL_BALANCE_V1 off can't reach (tb.routes.ts), so it is not attachable
 * for them. Every other type is.
 */
export async function canAttachToType(req: Request, txnType: string): Promise<boolean> {
  if (txnType !== 'aje') return true;
  if (req.userType === 'client') return false;
  return featureFlags.isEnabled(req.tenantId, 'TRIAL_BALANCE_V1');
}

/**
 * POST /document-drafts/:id/attach (U-95): full access to the draft's
 * current kind's resource and to the target transaction's resource
 * (resourceOfTarget), checked here ahead of idempotent() so a replay is
 * checked too, and again on the locked rows. The target is looked up in the
 * request's company and tenant-wide only (review L-2): another company's
 * transaction is treated as missing, as the service treats it (404), so a
 * 403 never reveals it. An AJE the request can't reach is 422
 * TARGET_NOT_ATTACHABLE (canAttachToType). A draft or transaction that isn't
 * there is left to the service (404).
 */
export async function requireAttachPermission(req: Request, _res: Response, next: NextFunction) {
  const id = req.params['id'] ?? '';
  const transactionId = (req.body as { transactionId?: unknown } | undefined)?.transactionId;
  if (UUID_RE.test(id) && req.companyId) {
    const r = await db.execute(sql`SELECT kind FROM document_drafts
      WHERE tenant_id = ${req.tenantId} AND company_id = ${req.companyId} AND id = ${id} LIMIT 1`);
    const kind = (r.rows[0] as { kind: DocumentDraftKind } | undefined)?.kind;
    if (kind && !(await canChangeKind(req, kind))) throw denied();
  }
  if (typeof transactionId === 'string' && UUID_RE.test(transactionId) && req.companyId) {
    const t = await db.execute(sql`SELECT txn_type FROM transactions
      WHERE tenant_id = ${req.tenantId} AND id = ${transactionId} AND status <> 'deleted'
        AND (company_id IS NULL OR company_id = ${req.companyId}) LIMIT 1`);
    const type = (t.rows[0] as { txn_type: string } | undefined)?.txn_type;
    if (type && !(await canAttachToType(req, type))) {
      throw AppError.unprocessableEntity('A document can\'t be attached to this kind of transaction.', 'TARGET_NOT_ATTACHABLE', { txnType: type });
    }
    if (type && !(await canChangeResource(req, resourceOfTarget(type)))) throw denied();
  }
  next();
}

/**
 * POST /banking/feed/accept items with documentDraft (U-181,
 * feed-accept-draft-v1): the attach permission pair, checked here ahead of
 * idempotent() so a replay is checked too, and again on the locked rows
 * (the service's failures). Each draft's current kind's resource (a draft
 * of another company or none is left to the service: a per-row 404), and
 * the entry's: a matched entry's resourceOfTarget (another company's left
 * to the service), a posted one's `transactions` (feed postings are
 * expenses and deposits). Any refusal is 403 for the whole request, as on
 * POST /document-drafts/:id/attach.
 */
export const requireFeedAcceptDraftPermission = withAcceptCheck(async (req: Request, _res: Response, next: NextFunction) => {
  if (!(await feedAcceptDraftAllowed(req, req.body))) throw denied();
  next();
}, async (req, step) => step.bodyOk && feedAcceptDraftAllowed(req, step.body));

async function feedAcceptDraftAllowed(req: Request, body: unknown): Promise<boolean> {
  const items = (body as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items) || !req.companyId) return true;
  for (const raw of items) {
    const it = raw as { documentDraft?: { id?: unknown }; matchTransactionId?: unknown } | null;
    const draftId = it?.documentDraft?.id;
    if (typeof draftId !== 'string' || !UUID_RE.test(draftId)) continue;
    const r = await db.execute(sql`SELECT kind FROM document_drafts
      WHERE tenant_id = ${req.tenantId} AND company_id = ${req.companyId} AND id = ${draftId} LIMIT 1`);
    const kind = (r.rows[0] as { kind: DocumentDraftKind } | undefined)?.kind;
    if (kind && !(await canChangeKind(req, kind))) return false;
    const target = it?.matchTransactionId;
    if (typeof target === 'string' && UUID_RE.test(target)) {
      const t = await db.execute(sql`SELECT txn_type FROM transactions
        WHERE tenant_id = ${req.tenantId} AND id = ${target} AND status <> 'deleted'
          AND (company_id IS NULL OR company_id = ${req.companyId}) LIMIT 1`);
      const type = (t.rows[0] as { txn_type: string } | undefined)?.txn_type;
      if (type && !(await canChangeResource(req, resourceOfTarget(type)))) return false;
    } else if (!(await canChangeResource(req, 'transactions'))) {
      return false;
    }
  }
  return true;
}

/** The attach permission checks of a request, for the service's recheck on the locked rows. */
export function draftAttachPermissionsOf(req: Request) {
  return {
    canKind: (k: DocumentDraftKind) => canChangeKind(req, k),
    canTarget: (r: ResourceKey) => canChangeResource(req, r),
    canAttachType: (t: string) => canAttachToType(req, t),
  };
}

/**
 * POST /document-drafts/:id/convert: full access to the resource of the
 * body's `kind`; a missing or other value is 400 INVALID_KIND.
 */
function convertKindOf(body: unknown): DocumentDraftKind | null {
  const kind = (body as { kind?: unknown } | null | undefined)?.kind;
  return typeof kind === 'string' && (DOCUMENT_CONVERT_KINDS as readonly string[]).includes(kind) ? kind as DocumentDraftKind : null;
}

export const requireConvertKindPermission = withAcceptCheck(async (req: Request, _res: Response, next: NextFunction) => {
  const kind = convertKindOf(req.body);
  if (!kind) throw AppError.badRequest(`kind must be one of ${DOCUMENT_CONVERT_KINDS.join(', ')}`, 'INVALID_KIND');
  if (!(await canChangeKind(req, kind))) throw denied();
  next();
}, async (req, step) => {
  // A kind the route would refuse (400) is never accepted.
  const kind = step.bodyOk ? convertKindOf(step.body) : null;
  return kind !== null && canChangeKind(req, kind);
});
