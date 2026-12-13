// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Projects on a posting's lines (projects-v1; ClientLedger U-35), the checks
 * every line writer runs through postTransaction and updateTransaction:
 *
 *  - Sales documents (invoice, sales receipt, credit memo) have one project,
 *    the header's (transactions.project_id); every line takes it (income,
 *    discount, billed cost and markup, A/R and tax). A line projectId that
 *    differs is 400 PROJECT_MISMATCH (Q-P47ah).
 *  - Other documents carry a project per line (Q-P47k). A line with a project
 *    and no contact takes the project's customer (Q-P47ag); a contact that
 *    isn't the project's customer is 400 PROJECT_CUSTOMER_MISMATCH.
 *  - The named projects are share-locked (FOR SHARE, id order) after the
 *    transaction rows (company-row-lock.ts order), and their customer and
 *    active flag are read from the locked rows. A new inactive project is 400
 *    PROJECT_INACTIVE; one the transaction already had (an edit that keeps
 *    it) or a copy's (recurring, duplicate, reinstate: Q-P47af) passes, a
 *    copy's with a warning.
 *
 * The keep rule for an edit that sends no projects (ledger fill, PB1) and the
 * billed-cost rule on a full edit (PB3) live in ledger.updateTransaction; this
 * module only applies the projects the lines end up with.
 */

import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Tx } from '../db/index.js';
import { billableCostLinks, transactions } from '../db/schema/index.js';
import * as projectsSvc from './projects.service.js';
import { isCopyingStoredDocument } from './stored-subcent.js';

/** Types whose project is the header's, stamped on every line. */
export const SALES_PROJECT_TYPES: readonly string[] = ['invoice', 'cash_sale', 'credit_memo'];

export interface ProjectLine { projectId?: string | null; contactId?: string | null; accountId: string }

export interface ProjectWarning { code: 'PROJECT_INACTIVE'; projectId: string; message: string }

/**
 * Applies and checks the projects of a line set, in place: every line's
 * projectId ends as a project id or null, and a project line with no contact
 * gets the project's customer. Returns the header project (sales documents
 * only; null otherwise) and the inactive-project warnings of a copy.
 *
 * `kept`: project ids the transaction already had (an edit), allowed while
 * inactive. `copy`: a copy of a stored document (Q-P47af), every inactive
 * project passes with a warning. `trusted`: a history import's lines, posted
 * as given (no inactive or customer check; the import builds them).
 */
export async function applyProjects(
  tx: Tx, tenantId: string, companyId: string | null,
  args: {
    salesDoc: boolean; contactId?: string | null; headerProjectId?: string | null; lines: ProjectLine[];
    kept?: ReadonlySet<string>; copy?: boolean; trusted?: boolean;
  },
): Promise<{ headerProjectId: string | null; warnings: ProjectWarning[] }> {
  const { lines } = args;
  let header: string | null = null;
  if (args.salesDoc) {
    header = args.headerProjectId ?? null;
    lines.forEach((l, i) => {
      if (l.projectId != null && l.projectId !== header) {
        throw projectsSvc.projectMismatch({ lineIndex: i, projectId: l.projectId, documentProjectId: header });
      }
      l.projectId = header;
    });
  } else {
    if (args.headerProjectId) {
      throw projectsSvc.projectMismatch({ documentProjectId: args.headerProjectId, reason: 'header_project_on_sales_documents_only' });
    }
    for (const l of lines) l.projectId = l.projectId ?? null;
  }

  const ids = [header, ...lines.map((l) => l.projectId)];
  const locked = await projectsSvc.lockProjects(tx, tenantId, companyId, ids);
  if (locked.size === 0) return { headerProjectId: header, warnings: [] };

  const warnings: ProjectWarning[] = [];
  if (!args.trusted) {
    for (const p of locked.values()) {
      if (p.isActive || args.kept?.has(p.id)) continue;
      if (!args.copy && !isCopyingStoredDocument()) throw projectsSvc.projectInactive(p.id);
      warnings.push({ code: 'PROJECT_INACTIVE', projectId: p.id, message: 'This copy keeps a project that is now inactive.' });
    }
  }
  if (header) {
    const p = locked.get(header)!;
    if (!args.trusted && (args.contactId ?? null) !== p.customerId) {
      throw projectsSvc.projectCustomerMismatch({ projectId: header, contactId: args.contactId ?? null });
    }
    return { headerProjectId: header, warnings };
  }
  lines.forEach((l, i) => {
    if (!l.projectId) return;
    const p = locked.get(l.projectId)!;
    if (!l.contactId) { l.contactId = p.customerId; return; }
    if (!args.trusted && l.contactId !== p.customerId) {
      throw projectsSvc.projectCustomerMismatch({ lineIndex: i, projectId: l.projectId, contactId: l.contactId });
    }
  });
  return { headerProjectId: null, warnings };
}

/**
 * The billed-cost rule on a full edit (PB3, Q-P47al): a carried billed line
 * whose new project is set and differs from its invoice's project is 400
 * PROJECT_MISMATCH. No project stays allowed (Q-P47ab).
 */
export async function assertBilledLineProjects(
  tx: Tx, tenantId: string, carried: ReadonlyArray<{ lineId: string; projectId: string | null | undefined }>,
): Promise<void> {
  const withProject = carried.filter((c) => !!c.projectId);
  if (withProject.length === 0) return;
  const rows = await tx.select({ lineId: billableCostLinks.sourceLineId, invoiceId: billableCostLinks.invoiceId, invoiceProjectId: transactions.projectId })
    .from(billableCostLinks)
    .innerJoin(transactions, and(eq(transactions.tenantId, billableCostLinks.tenantId), eq(transactions.id, billableCostLinks.invoiceId)))
    .where(and(eq(billableCostLinks.tenantId, tenantId), inArray(billableCostLinks.sourceLineId, withProject.map((c) => c.lineId)),
      isNull(billableCostLinks.releasedAt)));
  const invoiceOf = new Map(rows.map((r) => [r.lineId, r]));
  for (const c of withProject) {
    const inv = invoiceOf.get(c.lineId);
    if (inv && inv.invoiceProjectId !== c.projectId) {
      throw projectsSvc.projectMismatch({
        lineId: c.lineId, projectId: c.projectId, invoiceId: inv.invoiceId, invoiceProjectId: inv.invoiceProjectId ?? null,
        reason: 'billed_cost',
      });
    }
  }
}
