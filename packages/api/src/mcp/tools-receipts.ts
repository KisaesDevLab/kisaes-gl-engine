// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Practice > Receipts Inbox, over MCP. Mirrors portal-receipts.routes.ts:
// no portal users, no read-only role for changes, requireResource('attachments').
// The routes check no feature flag, but the screen is hidden while
// RECEIPT_PWA_V1 is off, so the tools ask for it too. The services are
// tenant-wide; every tool here keeps to the company it was called for.
// Files, their storage keys and the raw text recognition output never leave.

import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { portalReceipts, transactions } from '../db/schema/index.js';
import * as receipts from '../services/portal-receipts.service.js';
import { McpToolError, id, optInt, practiceTool, type ToolContext } from './registry.js';
import { untrusted } from './untrusted.js';

const COMMON = { resource: 'attachments', flags: ['RECEIPT_PWA_V1'] } as const;
const STATUSES = ['pending_ocr', 'ocr_failed', 'unmatched', 'auto_matched', 'manually_matched', 'dismissed', 'awaits_routing', 'statement_review', 'statement_imported'] as const;

/** A receipt of the company the tool was called for. */
async function receiptInCompany(ctx: ToolContext, receiptId: string) {
  const row = await db.query.portalReceipts.findFirst({
    where: and(eq(portalReceipts.tenantId, ctx.tenantId), eq(portalReceipts.companyId, ctx.companyId), eq(portalReceipts.id, receiptId)),
  });
  if (!row) throw new McpToolError('NOT_FOUND', `Receipt not found in ${ctx.companyName}.`);
  return row;
}

function assertNotStatement(r: { status: string }): void {
  if (r.status === 'statement_review' || r.status === 'statement_imported') {
    throw new McpToolError('IS_A_STATEMENT', 'This file is a bank statement that was imported or is being reviewed, not a receipt. Nothing was changed.');
  }
}

type ReceiptFields = Pick<typeof portalReceipts.$inferSelect,
  'id' | 'filename' | 'status' | 'capturedAt' | 'captureSource' | 'extractedVendor' | 'extractedDate' | 'extractedTotal' | 'matchedTransactionId'>;

const shown = (r: ReceiptFields) => ({
  id: r.id, status: r.status, received_at: r.capturedAt,
  sent_from: r.captureSource === 'portal' ? 'client portal' : 'practice',
  file_name: untrusted(r.filename, 'file name'),
  vendor: untrusted(r.extractedVendor, 'receipt text'),
  receipt_date: r.extractedDate, total: r.extractedTotal,
  transaction_id: r.matchedTransactionId,
});

practiceTool('list_receipts', {
  ...COMMON,
  title: 'Receipts inbox',
  description: 'The receipts and documents sent in for this company, newest first, with the vendor, date and total read from each and the transaction it is attached to. '
    + 'Reads only. The files themselves are opened in the app.',
  input: {
    status: z.enum(STATUSES).optional().describe('Only receipts with this status; "unmatched" are the ones still to attach'),
    limit: optInt('How many (default 50)', 200),
    offset: z.coerce.number().int().min(0).optional().describe('How many to skip'),
  },
  mode: 'read',
  handler: async (p, ctx) => {
    const { receipts: rows, total } = await receipts.listInbox(ctx.tenantId, {
      companyId: ctx.companyId, status: p.status, limit: p.limit ?? 50, offset: p.offset ?? 0,
    });
    return { total, receipts: rows.map(shown) };
  },
});

practiceTool('get_receipt', {
  ...COMMON,
  title: 'Receipt and possible matches',
  description: 'One receipt: what was read from it, and up to 10 transactions of this company it may belong to, best first '
    + '(amount within 2%, date within 7 days). Reads only; attach_receipt attaches it.',
  input: { receipt_id: id('The receipt') },
  mode: 'read',
  handler: async (p, ctx) => {
    const r = await receiptInCompany(ctx, p.receipt_id);
    const matches = await receipts.suggestMatches(ctx.tenantId, r.id, ctx.companyId);
    return {
      receipt: {
        ...shown(r), tax: r.extractedTax,
        line_items: r.extractedLineItems ? untrusted(JSON.stringify(r.extractedLineItems), 'receipt text') : null,
      },
      possible_matches: matches.map((m) => ({
        transaction_id: m.transactionId, contact: untrusted(m.vendor, 'contact name'), amount: m.amount, date: m.txnDate,
        score: m.score.toFixed(2), reasons: m.reasons,
      })),
    };
  },
});

practiceTool('attach_receipt', {
  ...COMMON,
  title: 'Attach a receipt to a transaction',
  description: 'Marks a receipt as belonging to a transaction of this company, replacing an earlier match. '
    + 'The transaction, its amounts and the ledger do not change. Nobody is contacted.',
  input: { receipt_id: id('The receipt'), transaction_id: id('The transaction it belongs to') },
  mode: 'write', simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    const r = await receiptInCompany(ctx, p.receipt_id);
    assertNotStatement(r);
    const txn = await db.query.transactions.findFirst({
      where: and(eq(transactions.tenantId, ctx.tenantId), eq(transactions.id, p.transaction_id)),
      columns: { id: true, companyId: true, voidedAt: true },
    });
    if (!txn || (txn.companyId && txn.companyId !== ctx.companyId)) {
      throw new McpToolError('NOT_FOUND', `Transaction not found in ${ctx.companyName}. Nothing was changed.`);
    }
    if (txn.voidedAt) throw new McpToolError('TRANSACTION_VOID', 'That transaction is void. Nothing was changed.');
    await receipts.attachToTransaction(ctx.tenantId, ctx.userId, r.id, txn.id);
    return { receipt_id: r.id, status: 'manually_matched', transaction_id: txn.id, previous_transaction_id: r.matchedTransactionId };
  },
});

practiceTool('dismiss_receipt', {
  ...COMMON,
  title: 'Dismiss a receipt',
  description: 'Marks a receipt as dismissed, so it no longer counts as waiting. The file is kept and nobody is contacted. '
    + 'attach_receipt still works on a dismissed receipt.',
  input: { receipt_id: id('The receipt') },
  mode: 'write', simpleMode: null, idempotent: true,
  handler: async (p, ctx) => {
    const r = await receiptInCompany(ctx, p.receipt_id);
    assertNotStatement(r);
    await receipts.dismissReceipt(ctx.tenantId, ctx.userId, r.id);
    return { receipt_id: r.id, status: 'dismissed', previous_status: r.status };
  },
});
