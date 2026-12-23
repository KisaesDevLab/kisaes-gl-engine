// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { Request } from 'express';
import { and, eq, inArray } from 'drizzle-orm';
import { SIMPLE_MODE_RESTRICTED, type SimpleModeKind, type SimpleModePolicy } from '@kis-books/shared';
import { db } from '../../db/index.js';
import { accounts, bankFeedItems, companies, journalLines, templateTransactions, transactions } from '../../db/schema/index.js';
import { AppError } from '../../utils/errors.js';
import { isFirmStaffForTenant } from '../reconciliation-signoff.service.js';
import { getSimpleModePolicy } from './policy.js';
import { simpleModeDoorFor, type SimpleModeDoor } from './routes.js';
import { MCP_SIMPLE_MODE, type McpSimpleModeDoor } from './mcp.js';

/**
 * Simple Mode enforcement (U-344, simple-mode-policy-v1). Runs in
 * authenticate() once the principal is known, before the routers: a write
 * whose door (routes.ts) resolves to a kind the host's policy blocks, sent
 * by a restricted caller on a Simple Mode company, is 403
 * SIMPLE_MODE_RESTRICTED. Reports outside the policy's list are refused
 * the same way. Reads are never refused. MCP tools call the same check
 * (mcp/registry.ts). A caller with no person (scheduler, worker) never
 * reaches here.
 */

/** Who is asking, as the restriction needs it (a request or an MCP call). */
export interface SimpleModeCaller {
  tenantId: string;
  companyId: string;
  userId?: string;
  userRole?: string;
  isSuperAdmin?: boolean;
  /** A plain API key ('api_key' with no agent principal). */
  plainApiKey?: boolean;
}

export const SIMPLE_MODE_MESSAGE = 'This is turned off while the company uses Simple Mode. Your accountant can do it, or turn Simple Mode off in company settings.';

export function simpleModeRefusal(kind: SimpleModeKind): AppError {
  return new AppError(403, SIMPLE_MODE_MESSAGE, SIMPLE_MODE_RESTRICTED, { kind });
}

export async function companyUsesSimpleMode(tenantId: string, companyId: string): Promise<boolean> {
  const [row] = await db.select({ on: companies.simpleMode }).from(companies)
    .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId))).limit(1);
  return row?.on === true;
}

/** Whether the policy limits this caller (the company's flag aside). */
export async function callerIsExempt(caller: SimpleModeCaller, policy: SimpleModePolicy = getSimpleModePolicy()): Promise<boolean> {
  if (!caller.userId) return true;
  const ex = policy.exempt;
  if (ex.includes('super_admin') && caller.isSuperAdmin) return true;
  if (ex.includes('api_key') && caller.plainApiKey) return true;
  if (ex.includes('owner') && caller.userRole === 'owner') return true;
  if (ex.includes('firm_staff') && await isFirmStaffForTenant(caller.userId, caller.tenantId)) return true;
  return false;
}

/** Whether Simple Mode limits this caller in this company now. */
export async function isSimpleModeRestricted(caller: SimpleModeCaller, policy: SimpleModePolicy = getSimpleModePolicy()): Promise<boolean> {
  if (!caller.companyId || !caller.tenantId) return false;
  // A policy that refuses nothing restricts nobody.
  if (policy.blocked.length === 0 && policy.reports === null) return false;
  if (!(await companyUsesSimpleMode(caller.tenantId, caller.companyId))) return false;
  return !(await callerIsExempt(caller, policy));
}

/** Throws when a restricted caller may not do `op` on `kind`. */
export function assertKindAllowed(kind: SimpleModeKind, op: 'create' | 'edit', policy: SimpleModePolicy = getSimpleModePolicy()): void {
  if (!policy.blocked.includes(kind)) return;
  if (op === 'edit' && policy.edits === 'allow') return;
  throw simpleModeRefusal(kind);
}

export function callerOfRequest(req: Request, companyId: string): SimpleModeCaller {
  return {
    tenantId: req.tenantId,
    companyId,
    userId: req.userId,
    userRole: req.userRole,
    isSuperAdmin: req.isSuperAdmin,
    plainApiKey: req.authKind === 'api_key' && req.principalKind !== 'agent',
  };
}

// ─── Kinds of transactions ────────────────────────────────────────

const TXN_KIND: Record<string, SimpleModeKind | null> = {
  invoice: 'invoice',
  customer_payment: 'customer_payment',
  returned_payment: 'customer_payment',
  cash_sale: 'cash_sale',
  journal_entry: 'journal_entry',
  aje: 'journal_entry',
  credit_memo: 'credit_memo',
  customer_refund: 'customer_refund',
  bill: 'bill',
  vendor_credit: 'vendor_credit',
  bill_payment: 'bill_payment',
  daily_sales: 'daily_sales',
  sales_tax_payment: 'sales_tax_payment',
  bad_debt_recovery: 'bad_debt_recovery',
  inventory_adjustment: 'inventory_adjustment',
  expense: null,
  check: null,
  transfer: null,
  deposit: null,
};

/** The kind of a transaction type; an unknown type counts as a journal entry (fail closed). */
export function kindOfTxnType(txnType: string | null | undefined): SimpleModeKind | null {
  if (!txnType) return null;
  return Object.prototype.hasOwnProperty.call(TXN_KIND, txnType) ? TXN_KIND[txnType]! : 'journal_entry';
}

async function paymentsClearingId(tenantId: string): Promise<string | null> {
  const [row] = await db.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.systemTag, 'payments_clearing'))).limit(1);
  return row?.id ?? null;
}

/** Account ids a request body names (accountId, lines / splits / items[].accountId, one level deep). */
function bodyAccountIds(body: unknown): string[] {
  const out: string[] = [];
  const take = (o: unknown) => {
    if (!o || typeof o !== 'object') return;
    const a = (o as Record<string, unknown>)['accountId'];
    if (typeof a === 'string') out.push(a);
  };
  const b = (body ?? {}) as Record<string, unknown>;
  take(b);
  for (const key of ['lines', 'splits', 'items']) {
    const xs = b[key];
    if (!Array.isArray(xs)) continue;
    for (const x of xs) {
      take(x);
      const inner = (x as Record<string, unknown> | null)?.['splits'];
      if (Array.isArray(inner)) inner.forEach(take);
    }
  }
  return out;
}

/** A deposit body is a Bank Deposit when a line deposits a source entry or posts to Payments Clearing. */
async function depositBodyKind(tenantId: string, body: unknown): Promise<SimpleModeKind | null> {
  const lines = (body as { lines?: unknown } | null)?.lines;
  if (Array.isArray(lines) && lines.some((l) => typeof (l as Record<string, unknown> | null)?.['sourceTransactionId'] === 'string')) {
    return 'bank_deposit';
  }
  const pc = await paymentsClearingId(tenantId);
  return pc && bodyAccountIds(body).includes(pc) ? 'bank_deposit' : null;
}

async function storedTxnKinds(tenantId: string, ids: string[]): Promise<SimpleModeKind[]> {
  if (ids.length === 0) return [];
  const rows = await db.select({ id: transactions.id, txnType: transactions.txnType }).from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, ids)));
  const out: SimpleModeKind[] = [];
  const deposits: string[] = [];
  for (const r of rows) {
    if (r.txnType === 'deposit') deposits.push(r.id);
    const k = kindOfTxnType(r.txnType);
    if (k) out.push(k);
  }
  if (deposits.length > 0) {
    const pc = await paymentsClearingId(tenantId);
    if (pc) {
      const hit = await db.select({ id: journalLines.transactionId }).from(journalLines)
        .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.transactionId, deposits), eq(journalLines.accountId, pc)))
        .limit(1);
      if (hit.length > 0) out.push('bank_deposit');
    }
  }
  return out;
}

async function feedItemKinds(tenantId: string, ids: string[], body: unknown): Promise<SimpleModeKind[]> {
  const pc = await paymentsClearingId(tenantId);
  const out: SimpleModeKind[] = [];
  const items = (body as { items?: unknown } | null)?.items;
  if (Array.isArray(items) && items.some((i) => typeof (i as Record<string, unknown> | null)?.['matchTransactionId'] === 'string')) {
    out.push('bank_match');
  }
  if (!pc) return out;
  if (bodyAccountIds(body).includes(pc)) return [...out, 'bank_deposit'];
  if (ids.length > 0) {
    const rows = await db.select({ a: bankFeedItems.assignedAccountId }).from(bankFeedItems)
      .where(and(eq(bankFeedItems.tenantId, tenantId), inArray(bankFeedItems.id, ids)));
    if (rows.some((r) => r.a === pc)) out.push('bank_deposit');
  }
  return out;
}

/**
 * The kinds a draft convert posts, by the body's `kind` (the service posts
 * that kind, whatever the draft was labelled): a bill is a bill; a check and
 * an expense (card charge, cash expense) follow POST /transactions. A
 * missing, statement or unknown kind is a bill, so it fails closed.
 */
export function kindsOfDraftConvert(target: unknown): SimpleModeKind[] {
  let txnType: string;
  switch (target) {
    case 'check': txnType = 'check'; break;
    case 'card_charge':
    case 'cash_expense': txnType = 'expense'; break;
    default: return ['bill'];
  }
  const kind = kindOfTxnType(txnType);
  return kind ? [kind] : [];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id segment after `after` in a path (`/api/v1/transactions/<id>/void`). */
function idAfter(path: string, after: string): string | null {
  const xs = path.split('?')[0]!.split('/');
  const i = xs.findIndex((s) => s.toLowerCase() === after);
  const id = i >= 0 ? xs[i + 1] : undefined;
  return id && UUID.test(id) ? id : null;
}

/** The kinds a write touches, with its op; [] when it touches none. */
export async function kindsOfWrite(door: SimpleModeDoor, tenantId: string, path: string, body: unknown): Promise<SimpleModeKind[]> {
  const k = door[2];
  const b = (body ?? {}) as Record<string, unknown>;
  switch (k) {
    case 'txn-body': {
      const t = typeof b['txnType'] === 'string' ? b['txnType'] : null;
      if (t === 'deposit') return [await depositBodyKind(tenantId, body)].filter((x): x is SimpleModeKind => !!x);
      const kind = kindOfTxnType(t);
      return kind ? [kind] : [];
    }
    case 'txn-stored':
    case 'txn-stored-body': {
      const id = idAfter(path, 'transactions');
      const out = id ? await storedTxnKinds(tenantId, [id]) : [];
      if (k === 'txn-stored-body') {
        const t = typeof b['txnType'] === 'string' ? b['txnType'] : null;
        if (t === 'deposit') {
          const d = await depositBodyKind(tenantId, body);
          if (d) out.push(d);
        } else {
          const kind = kindOfTxnType(t);
          if (kind) out.push(kind);
        }
      }
      return out;
    }
    case 'txn-bulk': {
      const ids = Array.isArray(b['txnIds']) ? (b['txnIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && UUID.test(x)) : [];
      return storedTxnKinds(tenantId, ids);
    }
    case 'feed-item': {
      const id = idAfter(path, 'feed');
      const items = Array.isArray(b['items']) ? (b['items'] as Array<Record<string, unknown>>) : [];
      const ids = [id, ...items.map((i) => i?.['id'])].filter((x): x is string => typeof x === 'string' && UUID.test(x));
      return feedItemKinds(tenantId, ids, body);
    }
    case 'feed-bulk': {
      const ids = Array.isArray(b['feedItemIds']) ? (b['feedItemIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && UUID.test(x)) : [];
      return feedItemKinds(tenantId, ids, body);
    }
    case 'template': {
      const id = idAfter(path, 'templates');
      if (!id) return ['recurring'];
      const [row] = await db.select({ kind: templateTransactions.kind }).from(templateTransactions)
        .where(and(eq(templateTransactions.tenantId, tenantId), eq(templateTransactions.id, id))).limit(1);
      const kind = row?.kind === 'journal_entry' ? 'journal_entry' : row?.kind === 'daily_sales' ? 'daily_sales' : null;
      return kind ? ['recurring', kind] : ['recurring'];
    }
    case 'draft-convert':
      return kindsOfDraftConvert(b['kind']);
    default:
      return [k];
  }
}

/** The kinds an MCP tool call touches; [] when none. */
export async function kindsOfMcpCall(door: McpSimpleModeDoor, tenantId: string, args: Record<string, unknown>): Promise<SimpleModeKind[]> {
  const arg = door.arg ? args[door.arg] : undefined;
  switch (door.kind) {
    case 'txn-arg':
      return typeof arg === 'string' && UUID.test(arg) ? storedTxnKinds(tenantId, [arg]) : [];
    case 'deposit-lines':
      return [await depositBodyKind(tenantId, { lines: args['lines'] })].filter((x): x is SimpleModeKind => !!x);
    case 'feed-arg':
      return typeof arg === 'string' && UUID.test(arg) ? feedItemKinds(tenantId, [arg], { accountId: args['account_id'] }) : [];
    case 'feed-list':
      return feedItemKinds(tenantId, Array.isArray(arg) ? arg.filter((x): x is string => typeof x === 'string' && UUID.test(x)) : [], {});
    default:
      return [door.kind];
  }
}

/**
 * The MCP check (mcp/server.ts, after the access check): a tool listed in
 * MCP_SIMPLE_MODE whose kinds the policy blocks, called by a restricted
 * person on a Simple Mode company, is refused like the route. `declared` is
 * the entry a tool carries itself (mcp/registry.ts simpleMode).
 */
export async function refuseSimpleModeMcpCall(
  toolName: string, caller: SimpleModeCaller, args: Record<string, unknown>, declared?: McpSimpleModeDoor | null,
): Promise<void> {
  const door = declared !== undefined ? declared : MCP_SIMPLE_MODE[toolName];
  if (!door) return;
  const policy = getSimpleModePolicy();
  if (policy.blocked.length === 0) return;
  if (door.op === 'edit' && policy.edits === 'allow') return;
  if (!(await isSimpleModeRestricted(caller, policy))) return;
  for (const kind of await kindsOfMcpCall(door, caller.tenantId, args)) assertKindAllowed(kind, door.op, policy);
}

// ─── Request-time checks (authenticate) ───────────────────────────

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

async function requestCompanyId(req: Request): Promise<string | null> {
  if (req.companyId) return req.companyId;
  const { resolveRequestCompanyId } = await import('../../middleware/company.js');
  try {
    return await resolveRequestCompanyId(req);
  } catch {
    // companyContext answers for a bad or excluded company; nothing to decide here.
    return null;
  }
}

/** Refuses a write through a blocked door (403 SIMPLE_MODE_RESTRICTED). */
export async function refuseSimpleModeWrite(req: Request): Promise<void> {
  if (!WRITE.has(req.method)) return;
  const policy = getSimpleModePolicy();
  if (policy.blocked.length === 0) return;
  const path = (req.originalUrl ?? req.url).split('?')[0]!;
  const door = simpleModeDoorFor(req.method, path);
  if (!door) return;
  const op = door[1];
  // With edits 'allow' a stored record may change, but not into a blocked
  // kind: a PUT that sets the type is judged like a create of that type.
  const retype = op === 'edit' && policy.edits === 'allow' && door[2] === 'txn-stored-body';
  if (op === 'edit' && policy.edits === 'allow' && !retype) return;
  const companyId = await requestCompanyId(req);
  if (!companyId || !req.tenantId) return;
  if (!(await isSimpleModeRestricted(callerOfRequest(req, companyId), policy))) return;
  if (retype) {
    const kinds = await kindsOfWrite([door[0], 'create', 'txn-body'], req.tenantId, path, req.body);
    for (const kind of kinds) assertKindAllowed(kind, 'create', policy);
    return;
  }
  const kinds = await kindsOfWrite(door, req.tenantId, path, req.body);
  for (const kind of kinds) assertKindAllowed(kind, op, policy);
}

/** The report slug of a report request (`/api/v1|v2/reports/<slug>`), the report builder, or Budget vs. Actual. */
export function reportOfPath(method: string, path: string, body?: unknown): string | null {
  const xs = path.toLowerCase().split('?')[0]!.split('/').filter(Boolean);
  if (xs[0] !== 'api' || (xs[1] !== 'v1' && xs[1] !== 'v2')) return null;
  if (xs.length === 5 && xs[2] === 'budgets' && xs[4] === 'vs-actual') return 'budget-vs-actual';
  if (xs[2] === 'report-builder') return 'report-builder';
  if (xs[2] !== 'reports') return null;
  const slug = xs[3];
  if (!slug) return null;
  // Report packs and their templates are firm-driven (D10), never limited here.
  if (slug === 'packs' || slug === 'pack-templates' || slug === 'catalog' || slug === 'letters') return null;
  if (slug === 'email' && method === 'POST') {
    const key = (body as { reportKey?: unknown } | null)?.reportKey;
    return typeof key === 'string' ? key.toLowerCase() : 'email';
  }
  return slug;
}

/** Refuses a report outside the policy's list for a restricted caller (403 SIMPLE_MODE_RESTRICTED). */
export async function refuseSimpleModeReport(req: Request): Promise<void> {
  const policy = getSimpleModePolicy();
  if (policy.reports === null) return;
  const path = (req.originalUrl ?? req.url).split('?')[0]!;
  const slug = reportOfPath(req.method, path, req.body);
  if (!slug || policy.reports.includes(slug)) return;
  const companyId = await requestCompanyId(req);
  if (!companyId || !req.tenantId) return;
  if (!(await isSimpleModeRestricted(callerOfRequest(req, companyId), policy))) return;
  throw new AppError(403, SIMPLE_MODE_MESSAGE, SIMPLE_MODE_RESTRICTED, { report: slug });
}
