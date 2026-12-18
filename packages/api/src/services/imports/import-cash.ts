// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * U-351 (imports-transactions-cash-v1): the cash kinds of a spreadsheet
 * documents file (check, deposit, transfer). The rules the upload and the
 * batch commit share:
 *
 * - Account kinds: a check's bank_account is a bank or card account (a
 *   numbered check from a bank account needs its payee: IMPORT_MISSING_FIELD); a
 *   deposit's and a transfer's a bank account; a transfer's to-account
 *   (line_account) a bank or card account other than the from-account. Else
 *   IMPORT_ACCOUNT_KIND. A deposit line on Payments Clearing, Undeposited
 *   Funds, A/R or A/P is IMPORT_FIELD_NOT_ALLOWED (a deposit of payments goes
 *   through the deposit screen, never an import).
 * - Duplicates: a live (posted) entry of the same engine type (expense,
 *   deposit, transfer) on the same bank account (and to-account), date and
 *   exact total, and the check number when the row has one (a card charge's
 *   number is its reference). Each entry matches at most one row, rows in
 *   file order.
 * - Check numbers: a numbered check from a bank account whose number any
 *   non-deleted entry on that account holds (void ones too, as the check
 *   service), or an earlier row of the file, is IMPORT_CHECK_NUMBER_USED,
 *   unless the row is a duplicate of that very entry (skipDuplicates decides).
 * - Payees: a check prefers a vendor and a deposit a customer (a 'both'
 *   contact next), then any single contact of that name. A name with no
 *   contact is a new payee: vendor for a check, customer for a deposit (the
 *   name's first row decides), created by the commit only with createPayees.
 */

import { sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import type { CanonicalTxnDocument, ImportNewPayee, ImportTxnDuplicate, ImportValidationError, TxnDocType } from '@kis-books/shared';
import type { DbOrTx } from '../../db/index.js';
import { BANK_DETAIL_TYPES } from '../bank-account-types.js';
import { CASH_DOC_TYPES, checkNumberOf } from './adapters/transactions.js';

export type CashAccountKind = 'bank' | 'card' | 'other';

export interface CashAccountRow { id: string; accountType: string; detailType: string | null; systemTag: string | null }

/** The kind of an account for the cash rules. */
export function cashAccountKind(a: CashAccountRow | undefined): CashAccountKind {
  if (!a) return 'other';
  if (a.accountType === 'asset' && BANK_DETAIL_TYPES.includes(a.detailType ?? '')) return 'bank';
  if (a.accountType === 'liability' && a.detailType === 'credit_card') return 'card';
  return 'other';
}

/** Accounts a plain deposit line may not use: the receivables side of deposits (deposit screen) and A/R, A/P. */
export function depositLineRefused(a: CashAccountRow | undefined): boolean {
  if (!a) return false;
  return ['payments_clearing', 'undeposited_funds', 'accounts_receivable', 'accounts_payable'].includes(a.systemTag ?? '')
    || ['accounts_receivable', 'accounts_payable'].includes(a.detailType ?? '');
}

export const isCash = (d: CanonicalTxnDocument): boolean => CASH_DOC_TYPES.has(d.docType);

/** The engine transaction type a cash document posts as. */
export function engineTypeOf(docType: TxnDocType): 'expense' | 'deposit' | 'transfer' {
  return docType === 'deposit' ? 'deposit' : docType === 'transfer' ? 'transfer' : 'expense';
}

/** The exact total of a document's lines. */
export const docTotal = (d: CanonicalTxnDocument) => d.lines.reduce((s, l) => s.plus(l.amount), new Decimal(0));

interface Resolver {
  account: (cell: string) => string | null;
  accountRow: (id: string) => CashAccountRow | undefined;
}

const err = (rowNumber: number, field: string, code: string, message: string): ImportValidationError => ({ rowNumber, field, code, message });

/** Account kind rules of the cash documents (row order). Unknown accounts are IMPORT_UNKNOWN_REF elsewhere. */
export function cashAccountProblems(docs: CanonicalTxnDocument[], look: Resolver): ImportValidationError[] {
  const out: ImportValidationError[] = [];
  for (const d of docs) {
    if (!isCash(d) || !d.bankAccount) continue;
    const bankId = look.account(d.bankAccount);
    if (bankId) {
      const kind = cashAccountKind(look.accountRow(bankId));
      const ok = d.docType === 'check' ? kind !== 'other' : kind === 'bank';
      if (!ok) {
        out.push(err(d.rowNumber, 'bank_account', 'IMPORT_ACCOUNT_KIND', `Row ${d.rowNumber}: bank_account must be a bank account${d.docType === 'check' ? ' or a credit card account' : ''}.`));
      } else if (d.docType === 'check' && kind === 'bank' && d.number && !d.name) {
        out.push(err(d.rowNumber, 'name', 'IMPORT_MISSING_FIELD', `Row ${d.rowNumber}: a numbered check needs its payee (name).`));
      }
    }
    for (const l of d.lines) {
      const id = l.account ? look.account(l.account) : null;
      if (!id) continue;
      if (d.docType === 'transfer' && (cashAccountKind(look.accountRow(id)) === 'other' || id === bankId)) {
        out.push(err(l.rowNumber, 'line_account', 'IMPORT_ACCOUNT_KIND', `Row ${l.rowNumber}: a transfer goes to another bank or credit card account.`));
      } else if (d.docType === 'deposit' && depositLineRefused(look.accountRow(id))) {
        out.push(err(l.rowNumber, 'line_account', 'IMPORT_FIELD_NOT_ALLOWED', `Row ${l.rowNumber}: a deposit line can't use a receivables, payables or payments clearing account.`));
      }
    }
  }
  return out;
}

/** The posted check number a numbered cash row carries: a bank check's number (card charges have none). */
export function checkNumberToPost(d: CanonicalTxnDocument, look: Resolver): { bankId: string; number: number } | null {
  if (d.docType !== 'check' || !d.number || !d.bankAccount) return null;
  const n = checkNumberOf(d.number);
  const bankId = look.account(d.bankAccount);
  if (n === null || !bankId || cashAccountKind(look.accountRow(bankId)) !== 'bank') return null;
  return { bankId, number: n };
}

interface Candidate { id: string; txnType: string; date: string; total: string; checkNumber: number | null; txnNumber: string | null; bank: string; to: string | null }

/**
 * Live entries a cash row of the file duplicates: rowNumber (the document's first row) -> transaction id. Each entry
 * matches at most one row, rows in file order. Read on `ex` (the commit reads it in its transaction, before posting).
 */
export async function findCashDuplicates(
  ex: DbOrTx, tenantId: string, companyId: string, docs: CanonicalTxnDocument[], look: Resolver,
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const keyed = docs.filter(isCash).map((d) => ({ d, bankId: d.bankAccount ? look.account(d.bankAccount) : null }))
    .filter((x): x is { d: CanonicalTxnDocument; bankId: string } => !!x.bankId);
  if (keyed.length === 0) return out;
  const dates = [...new Set(keyed.map((x) => x.d.date))];
  const banks = [...new Set(keyed.map((x) => x.bankId))];
  const r = await ex.execute(sql`
    SELECT t.id::text AS id, t.txn_type AS txn_type, t.txn_date::text AS d, t.total::text AS total,
      t.check_number AS check_number, t.txn_number AS txn_number, jl.account_id::text AS bank,
      (SELECT x.account_id::text FROM journal_lines x WHERE x.transaction_id = t.id AND x.is_void_reversal = false
         AND x.debit > 0 ORDER BY x.line_order, x.id LIMIT 1) AS to_account
    FROM transactions t
    JOIN journal_lines jl ON jl.transaction_id = t.id AND jl.tenant_id = t.tenant_id AND jl.is_void_reversal = false
    WHERE t.tenant_id = ${tenantId} AND (t.company_id = ${companyId} OR t.company_id IS NULL)
      AND t.status = 'posted' AND t.txn_type IN ('expense', 'deposit', 'transfer')
      AND t.txn_date = ANY(${`{${dates.join(',')}}`}::date[])
      AND jl.account_id = ANY(${`{${banks.join(',')}}`}::uuid[])
      AND ((t.txn_type = 'deposit' AND jl.debit > 0) OR (t.txn_type <> 'deposit' AND jl.credit > 0))
    ORDER BY t.created_at, t.id`);
  const cands: Candidate[] = (r.rows as Array<Record<string, unknown>>).map((x) => ({
    id: String(x['id']), txnType: String(x['txn_type']), date: String(x['d']), total: String(x['total'] ?? '0'),
    checkNumber: x['check_number'] === null || x['check_number'] === undefined ? null : Number(x['check_number']),
    txnNumber: (x['txn_number'] as string | null) ?? null, bank: String(x['bank']), to: (x['to_account'] as string | null) ?? null,
  }));
  const used = new Set<string>();
  for (const { d, bankId } of keyed) {
    const type = engineTypeOf(d.docType);
    const total = docTotal(d);
    const card = cashAccountKind(look.accountRow(bankId)) === 'card';
    const toId = d.docType === 'transfer' && d.lines[0]?.account ? look.account(d.lines[0].account) : null;
    const hit = cands.find((c) => !used.has(c.id) && c.txnType === type && c.bank === bankId && c.date === d.date
      && new Decimal(c.total).equals(total)
      && (d.docType !== 'transfer' || c.to === toId)
      && (!d.number || (card ? c.txnNumber === d.number : c.checkNumber === checkNumberOf(d.number))));
    if (hit) { used.add(hit.id); out.set(d.rowNumber, hit.id); }
  }
  return out;
}

/** Whether a non-deleted entry on the bank account (void ones too) holds the check number. */
export async function checkNumberHeld(ex: DbOrTx, tenantId: string, bankId: string, n: number): Promise<boolean> {
  const r = await ex.execute(sql`
    SELECT 1 FROM transactions t JOIN journal_lines jl ON jl.transaction_id = t.id AND jl.account_id = ${bankId}
    WHERE t.tenant_id = ${tenantId} AND t.check_number = ${n} AND t.status <> 'deleted' LIMIT 1`);
  return r.rows.length > 0;
}

/**
 * Upload-time IMPORT_CHECK_NUMBER_USED: a number already held on the bank account (not by the entry the row
 * duplicates), or repeated in the file on the same account.
 */
export async function checkNumberProblems(
  ex: DbOrTx, tenantId: string, docs: CanonicalTxnDocument[], look: Resolver, duplicates: Map<number, string>,
): Promise<ImportValidationError[]> {
  const out: ImportValidationError[] = [];
  const seen = new Set<string>();
  for (const d of docs) {
    const c = checkNumberToPost(d, look);
    if (!c) continue;
    const k = `${c.bankId}:${c.number}`;
    const repeated = seen.has(k);
    seen.add(k);
    if (repeated || (!duplicates.has(d.rowNumber) && await checkNumberHeld(ex, tenantId, c.bankId, c.number))) {
      out.push(err(d.rowNumber, 'number', 'IMPORT_CHECK_NUMBER_USED', `Row ${d.rowNumber}: check number ${c.number} is already used on this bank account.`));
    }
  }
  return out;
}

/** The kind a new payee of a cash document gets. */
export function newPayeeKind(docType: TxnDocType): 'vendor' | 'customer' {
  return docType === 'deposit' ? 'customer' : 'vendor';
}

/**
 * Names of cash documents with no contact (contact() reason 'unknown'), one entry per name (case and spacing
 * folded), its first row deciding the kind. `only` limits it to those documents' rows.
 */
export function newPayeesOf(
  docs: CanonicalTxnDocument[],
  contact: (name: string, docType: TxnDocType) => { id: string } | { reason: 'unknown' | 'ambiguous' },
  only?: (d: CanonicalTxnDocument) => boolean,
): ImportNewPayee[] {
  const byKey = new Map<string, ImportNewPayee>();
  for (const d of docs) {
    if (!isCash(d) || !d.name || (only && !only(d))) continue;
    const c = contact(d.name, d.docType);
    if (!('reason' in c) || c.reason !== 'unknown') continue;
    const k = payeeKey(d.name);
    const p = byKey.get(k);
    if (p) p.rows.push(d.rowNumber);
    else byKey.set(k, { name: d.name.trim().replace(/\s+/g, ' '), contactType: newPayeeKind(d.docType), rows: [d.rowNumber] });
  }
  return [...byKey.values()];
}

/** How names are compared (as the documents' name lookup). */
export const payeeKey = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** The duplicates list of a preview. */
export function duplicatesList(m: Map<number, string>): ImportTxnDuplicate[] {
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([rowNumber, transactionId]) => ({ rowNumber, transactionId }));
}

/** The raw per-account check counters (check_settings.nextCheckNumbers[accountId]); null when absent. */
export async function readCheckCounters(ex: DbOrTx, tenantId: string, companyId: string, accountIds: string[]): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  if (accountIds.length === 0) return out;
  const r = await ex.execute(sql`SELECT check_settings AS s FROM companies WHERE tenant_id = ${tenantId} AND id = ${companyId}`);
  const s = (r.rows[0] as { s: { nextCheckNumbers?: Record<string, unknown> } | null } | undefined)?.s ?? null;
  for (const id of accountIds) {
    const v = s?.nextCheckNumbers?.[id];
    out[id] = v === undefined || v === null ? null : Number(v);
  }
  return out;
}
