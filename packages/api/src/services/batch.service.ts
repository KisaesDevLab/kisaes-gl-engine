// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { AMOUNT_SUBCENT_MESSAGE, hasSubCent } from '@kis-books/shared';
import { eq, and, sql, ilike, inArray, desc, or, isNull } from 'drizzle-orm';
import { db, pool } from '../db/index.js';
import { accounts, contacts, transactions, journalLines } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import * as expenseService from './expense.service.js';
import * as depositService from './deposit.service.js';
import * as invoiceService from './invoice.service.js';
import * as creditMemoService from './credit-memo.service.js';
import * as journalEntryService from './journal-entry.service.js';
import * as ledger from './ledger.service.js';
import * as billService from './bill.service.js';
import * as paymentService from './payment.service.js';
import * as documentNumbers from './document-number.service.js';
import { escapeLike } from '../utils/sql-like.js';
import DecimalLib from 'decimal.js';
import { BATCH_MAX_ROWS } from '@kis-books/shared';
import { ZodError } from 'zod';

const Decimal = DecimalLib.default || DecimalLib;
type DecimalValue = InstanceType<typeof Decimal>;

/** A number or numeric string as a Decimal; anything unparseable is 0 (the single-type shape's old leniency). */
function lenientDecimal(v: number | string | undefined): DecimalValue {
  if (v === undefined || v === '') return new Decimal(0);
  try {
    const d = new Decimal(typeof v === 'number' ? String(v) : v.trim());
    return d.isFinite() ? d : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

// ─── Fuzzy Matching ──────────────────────────────────────────────

// With a companyId, lookups see only tenant-wide rows (company_id NULL) and
// that company's: the same scope rule the ledger applies when posting.
function contactScope(tenantId: string, companyId?: string) {
  return companyId
    ? and(eq(contacts.tenantId, tenantId), or(isNull(contacts.companyId), eq(contacts.companyId, companyId)))
    : eq(contacts.tenantId, tenantId);
}

function accountScope(tenantId: string, companyId?: string) {
  return companyId
    ? and(eq(accounts.tenantId, tenantId), or(isNull(accounts.companyId), eq(accounts.companyId, companyId)))
    : eq(accounts.tenantId, tenantId);
}

/**
 * Exact display name, then case-insensitive, then up to three partial
 * suggestions. Among several contacts with the name, one of `contactType`
 * (or 'both') wins.
 */
export async function resolveContactByName(tenantId: string, name: string, contactType?: string, companyId?: string) {
  if (!name.trim()) return { match: null, suggestions: [], isExact: false };
  const scope = contactScope(tenantId, companyId);
  const pick = <T extends { contactType: string }>(rows: T[]) =>
    (contactType ? rows.find((r) => r.contactType === contactType || r.contactType === 'both') : undefined) ?? rows[0];

  // Exact match
  const exact = pick(await db.select().from(contacts)
    .where(and(scope, eq(contacts.displayName, name.trim()))).limit(20));
  if (exact) return { match: exact, suggestions: [], isExact: true };

  // Case-insensitive
  const ci = pick(await db.select().from(contacts)
    .where(and(scope, ilike(contacts.displayName, escapeLike(name.trim())))).limit(20));
  if (ci) return { match: ci, suggestions: [], isExact: false };

  // Fuzzy — search for partial matches
  const fuzzyRows = await db.select().from(contacts)
    .where(and(scope, ilike(contacts.displayName, `%${escapeLike(name.trim())}%`)))
    .limit(3);

  return { match: null, suggestions: fuzzyRows, isExact: false };
}

export async function resolveAccountByName(tenantId: string, name: string, companyId?: string) {
  if (!name.trim()) return { match: null, suggestions: [], isExact: false };
  const scope = accountScope(tenantId, companyId);

  // Exact match by name
  const [exact] = await db.select().from(accounts).where(and(scope, eq(accounts.name, name.trim()))).limit(1);
  if (exact) return { match: exact, suggestions: [], isExact: true };

  // Exact match by account number
  const [byNum] = await db.select().from(accounts).where(and(scope, eq(accounts.accountNumber, name.trim()))).limit(1);
  if (byNum) return { match: byNum, suggestions: [], isExact: true };

  // Case-insensitive
  const ciRows = await db.select().from(accounts)
    .where(and(scope, ilike(accounts.name, escapeLike(name.trim()))))
    .limit(1);
  if (ciRows.length > 0) return { match: ciRows[0]!, suggestions: [], isExact: false };

  // Fuzzy
  const fuzzyRows = await db.select().from(accounts)
    .where(and(scope, ilike(accounts.name, `%${escapeLike(name.trim())}%`)))
    .limit(3);

  return { match: null, suggestions: fuzzyRows, isExact: false };
}

// ─── Account autofill for a selected contact ─────────────────────
// P&L (category) account types — the "Account" column on a batch line
// posts to one of these. Balance-sheet types (asset/liability/equity)
// are the cash / AR / AP / clearing side of the entry and must never be
// suggested as the category.
const CATEGORY_ACCOUNT_TYPES = ['revenue', 'cogs', 'expense', 'other_revenue', 'other_expense'];

export type SuggestedAccountSource = 'default' | 'recent';

// Suggest the category account to prefill when a contact is picked on a
// batch line: (1) the contact's configured default expense account, else
// (2) the most-recently-used category account from a prior transaction
// with that contact. Returns null when neither is available.
export async function suggestAccountForContact(
  tenantId: string,
  contactId: string,
): Promise<{ accountId: string | null; source: SuggestedAccountSource | null }> {
  if (!contactId) return { accountId: null, source: null };

  const contact = await db.query.contacts.findFirst({
    where: and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)),
  });
  if (!contact) return { accountId: null, source: null };

  // 1. Configured default wins.
  if (contact.defaultExpenseAccountId) {
    return { accountId: contact.defaultExpenseAccountId, source: 'default' };
  }

  // 2. Most recent category account posted on a transaction for this
  //    contact. Ordered by transaction date, then insertion order.
  const rows = await db
    .select({ accountId: journalLines.accountId })
    .from(transactions)
    .innerJoin(journalLines, eq(journalLines.transactionId, transactions.id))
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(and(
      eq(transactions.tenantId, tenantId),
      eq(transactions.contactId, contactId),
      inArray(accounts.accountType, CATEGORY_ACCOUNT_TYPES),
      eq(accounts.isActive, true),
    ))
    .orderBy(desc(transactions.txnDate), desc(transactions.createdAt))
    .limit(1);

  return rows[0]?.accountId
    ? { accountId: rows[0].accountId, source: 'recent' }
    : { accountId: null, source: null };
}

// ─── Validation ──────────────────────────────────────────────────

interface BatchRow {
  rowNumber: number;
  date?: string;
  refNo?: string;
  contactName?: string;
  accountName?: string;
  memo?: string;
  amount?: number | string;
  debit?: number | string;
  credit?: number | string;
  description?: string;
  dueDate?: string;
  invoiceNo?: string;
  // ADR 0XX §4 / build-plan Phase 8 — per-row tag flows straight onto
  // the single split line this row produces. Optional; when absent the
  // service-layer default-tag resolver still gets a chance to fill it
  // from item/vendor/bank-rule sources.
  tagId?: string | null;
  // Picked in the grid — preferred over the name lookup when present.
  accountId?: string | null;
  contactId?: string | null;
}

// Types that post against the bank / credit-card account chosen at the
// top of the grid. Without it the create calls below would hit a
// null pay-from / deposit-to account.
const CONTEXT_ACCOUNT_TYPES = new Set(['expense', 'deposit', 'credit_card_charge', 'credit_card_credit', 'customer_payment']);

interface RowResult {
  rowNumber: number;
  status: 'valid' | 'invalid' | 'warning';
  resolvedContactId: string | null;
  resolvedAccountId: string | null;
  errors: Array<{ field: string; message: string }>;
  newContact?: { displayName: string; contactType: string };
  /** customer_payment rows: the open invoice the Invoice No. names (the payment is applied to it). */
  resolvedInvoiceId?: string | null;
}

/** The longest number the books store on a transaction (transactions.txn_number). */
const TXN_NUMBER_MAX = 50;

export async function validateBatch(tenantId: string, txnType: string, contextAccountId: string | null, rows: BatchRow[], companyId?: string): Promise<{ validCount: number; invalidCount: number; rows: RowResult[] }> {
  const results: RowResult[] = [];
  let validCount = 0, invalidCount = 0;

  if (CONTEXT_ACCOUNT_TYPES.has(txnType) && !contextAccountId) {
    throw AppError.badRequest('Choose the bank or credit card account at the top of the batch first.');
  }

  // Validate context account exists (if required)
  if (contextAccountId) {
    const ctxAccount = await db.query.accounts.findFirst({
      where: and(accountScope(tenantId, companyId), eq(accounts.id, contextAccountId)),
    });
    if (!ctxAccount) throw AppError.badRequest('Context account not found');
    // Customer payments go through Receive Payment's rules: a bank account or
    // Payments Clearing, never A/R itself.
    if (txnType === 'customer_payment' && (ctxAccount.accountType !== 'asset'
      || ctxAccount.systemTag === 'accounts_receivable' || ctxAccount.systemTag === 'customer_deposits'
      || ctxAccount.detailType === 'accounts_receivable' || ctxAccount.detailType === 'accounts_payable')) {
      throw AppError.badRequest('Choose a bank account or Payments Clearing to deposit the payments to.', 'DEPOSIT_ACCOUNT_INVALID', {
        accountId: contextAccountId,
      });
    }
  }

  // Open invoices per customer (customer_payment rows), read once per customer.
  const openInvoices = new Map<string, {
    open: Awaited<ReturnType<typeof paymentService.getOpenInvoicesForCustomer>>; error: string | null;
  }>();
  // Invoice numbers typed earlier in this batch (invoice rows): the second use is refused.
  const typedInvoiceNumbers = new Set<string>();

  for (const row of rows) {
    const errors: Array<{ field: string; message: string }> = [];
    let resolvedContactId: string | null = null;
    let resolvedAccountId: string | null = null;
    let newContact: { displayName: string; contactType: string } | undefined;

    // Date required
    if (!row.date) errors.push({ field: 'date', message: 'Date is required' });

    // Amount required (except JE which uses debit/credit)
    if (txnType !== 'journal_entry') {
      const amt = lenientDecimal(row.amount);
      if (!amt.greaterThan(0)) errors.push({ field: 'amount', message: 'Amount must be greater than 0' });
      if (hasSubCent(row.amount)) errors.push({ field: 'amount', message: AMOUNT_SUBCENT_MESSAGE }); // U-303
    } else {
      const d = lenientDecimal(row.debit);
      const c = lenientDecimal(row.credit);
      if (d.isZero() && c.isZero()) errors.push({ field: 'debit', message: 'Debit or credit is required' });
      if (d.greaterThan(0) && c.greaterThan(0)) errors.push({ field: 'debit', message: 'Cannot have both debit and credit' });
      if (hasSubCent(row.debit)) errors.push({ field: 'debit', message: AMOUNT_SUBCENT_MESSAGE }); // U-303
      if (hasSubCent(row.credit)) errors.push({ field: 'credit', message: AMOUNT_SUBCENT_MESSAGE });
    }

    // Resolve account: the picked id first (tenant-scoped), else by name.
    if (row.accountId) {
      const picked = await db.query.accounts.findFirst({
        where: and(accountScope(tenantId, companyId), eq(accounts.id, row.accountId)),
      });
      if (picked) resolvedAccountId = picked.id;
      else errors.push({ field: 'account_name', message: 'Selected account was not found' });
    } else if (row.accountName) {
      const resolved = await resolveAccountByName(tenantId, row.accountName, companyId);
      if (resolved.match) {
        resolvedAccountId = resolved.match.id;
      } else if (resolved.suggestions.length > 0) {
        const suggestion = resolved.suggestions[0]!;
        errors.push({ field: 'account_name', message: `Account '${row.accountName}' not found. Did you mean '${suggestion.name}'?` });
      } else {
        errors.push({ field: 'account_name', message: `Account '${row.accountName}' not found` });
      }
    } else if (txnType !== 'customer_payment') {
      errors.push({ field: 'account_name', message: 'Account is required' });
    }

    // Resolve contact: the picked id first (tenant-scoped), else by name.
    if (row.contactId) {
      const picked = await db.query.contacts.findFirst({
        where: and(contactScope(tenantId, companyId), eq(contacts.id, row.contactId)),
      });
      if (picked) resolvedContactId = picked.id;
      else errors.push({ field: 'contact_name', message: 'Selected contact was not found' });
    } else if (row.contactName) {
      const contactTypeForResolve = ['invoice', 'credit_memo', 'customer_payment'].includes(txnType) ? 'customer' : 'vendor';
      const resolved = await resolveContactByName(tenantId, row.contactName, contactTypeForResolve, companyId);
      if (resolved.match) {
        resolvedContactId = resolved.match.id;
      } else {
        // Will auto-create
        newContact = { displayName: row.contactName, contactType: contactTypeForResolve };
      }
    } else if (['invoice', 'credit_memo', 'customer_payment'].includes(txnType)) {
      errors.push({ field: 'contact_name', message: 'Customer is required' });
    } else if (txnType === 'bill') {
      errors.push({ field: 'contact_name', message: 'Vendor is required' });
    }

    // Customer payment: the Invoice No. names one open invoice of the
    // customer, and the payment is applied to it. An empty Invoice No. leaves
    // the whole amount as a credit for the customer (as Receive Payment does
    // with nothing ticked).
    let resolvedInvoiceId: string | null = null;
    const invoiceNo = row.invoiceNo?.trim() ?? '';
    if (txnType === 'customer_payment' && resolvedContactId) {
      // Read for every payment row, with or without an Invoice No.: it also
      // checks that the name is a customer of this company, as posting will.
      let known = openInvoices.get(resolvedContactId);
      if (!known) {
        try {
          known = { open: await paymentService.getOpenInvoicesForCustomer(tenantId, resolvedContactId, companyId), error: null };
        } catch (err) {
          if (!(err instanceof AppError)) throw err;
          known = { open: [], error: err.message };
        }
        openInvoices.set(resolvedContactId, known);
      }
      if (known.error) {
        errors.push({ field: 'contact_name', message: known.error });
      } else if (invoiceNo) {
        const exact = known.open.filter((i) => i.invoiceNumber === invoiceNo);
        const hits = exact.length > 0 ? exact : known.open.filter((i) => (i.invoiceNumber ?? '').toLowerCase() === invoiceNo.toLowerCase());
        if (hits.length === 1) {
          resolvedInvoiceId = hits[0]!.id;
        } else if (hits.length > 1) {
          errors.push({ field: 'invoice_no', message: `This customer has more than one open invoice numbered '${invoiceNo}'. Use Receive Payment to choose the invoice.` });
        } else {
          errors.push({ field: 'invoice_no', message: `Invoice '${invoiceNo}' is not an open invoice of this customer. Fix the number, or leave it empty to keep the payment as a customer credit.` });
        }
      }
    } else if (txnType === 'customer_payment' && invoiceNo && newContact) {
      errors.push({ field: 'invoice_no', message: `Customer '${newContact.displayName}' is new and has no invoices. Leave Invoice No. empty, or pick an existing customer.` });
    }

    // Invoice: a typed Invoice No. becomes the invoice's number, so it must
    // fit and be free (checked here, so a taken number stops the batch
    // before anything posts).
    if (txnType === 'invoice' && invoiceNo) {
      if (invoiceNo.length > TXN_NUMBER_MAX) {
        errors.push({ field: 'invoice_no', message: `The invoice number can be at most ${TXN_NUMBER_MAX} characters` });
      } else if (typedInvoiceNumbers.has(invoiceNo)) {
        errors.push({ field: 'invoice_no', message: `Invoice number '${invoiceNo}' is used on an earlier row of this batch` });
      } else {
        typedInvoiceNumbers.add(invoiceNo);
        const clash = await documentNumbers.checkDuplicate(tenantId, 'invoice', invoiceNo, { companyId, warnOnly: true });
        if (clash.length > 0) errors.push({ field: 'invoice_no', message: `Invoice number '${invoiceNo}' is already in use` });
      }
    }

    const status = errors.length > 0 ? 'invalid' : newContact ? 'warning' : 'valid';
    if (status === 'valid' || status === 'warning') validCount++;
    else invalidCount++;

    results.push({
      rowNumber: row.rowNumber, status, resolvedContactId, resolvedAccountId, errors, newContact,
      ...(txnType === 'customer_payment' ? { resolvedInvoiceId } : {}),
    });
  }

  // JE balance validation per ref group: exact decimals, no tolerance
  // (U-71), the same rule the ledger applies when the entry posts (U-65).
  if (txnType === 'journal_entry') {
    const groups = new Map<string, { debits: DecimalValue; credits: DecimalValue; rowNumbers: number[] }>();
    for (const row of rows) {
      const key = `${row.date}|${row.refNo || row.rowNumber}`;
      if (!groups.has(key)) groups.set(key, { debits: new Decimal(0), credits: new Decimal(0), rowNumbers: [] });
      const g = groups.get(key)!;
      g.debits = g.debits.plus(lenientDecimal(row.debit));
      g.credits = g.credits.plus(lenientDecimal(row.credit));
      g.rowNumbers.push(row.rowNumber);
    }
    for (const [, group] of groups) {
      if (!group.debits.equals(group.credits)) {
        for (const rn of group.rowNumbers) {
          const r = results.find((r) => r.rowNumber === rn);
          if (r) {
            if (r.status !== 'invalid') { invalidCount++; validCount--; }
            r.status = 'invalid';
            r.errors.push({ field: 'debit', message: `Journal entry group does not balance: debits ${group.debits.toFixed(2)} != credits ${group.credits.toFixed(2)}` });
          }
        }
      }
    }
  }

  return { validCount: Math.max(0, validCount), invalidCount, rows: results };
}

// ─── Save ────────────────────────────────────────────────────────

export async function saveBatch(
  tenantId: string,
  txnType: string,
  contextAccountId: string | null,
  rows: BatchRow[],
  options: { autoCreateContacts?: boolean; skipInvalid?: boolean } = {},
  userId?: string,
  companyId?: string,
) {
  // Validate first
  const validation = await validateBatch(tenantId, txnType, contextAccountId, rows, companyId);

  if (!options.skipInvalid && validation.invalidCount > 0) {
    throw AppError.badRequest(`Batch has ${validation.invalidCount} invalid rows. Fix errors or enable skip_invalid.`);
  }

  // A customer payment needs its customer: an unknown name with contact
  // creation off is refused before anything posts.
  if (txnType === 'customer_payment' && !options.autoCreateContacts) {
    const unknown = validation.rows.filter((r) => r.status !== 'invalid' && !r.resolvedContactId && r.newContact);
    if (unknown.length > 0) {
      throw AppError.badRequest(
        `${unknown.length} row(s) name a customer that does not exist; nothing was saved. Turn on creating new contacts, or pick existing customers.`,
        'BATCH_CONTACT_NOT_FOUND',
        { rowNumbers: unknown.map((r) => r.rowNumber) },
      );
    }
  }

  const savedTxns: Array<{ id: string; txnNumber: string | null; rowNumber: number }> = [];
  const createdContacts: Array<{ displayName: string; id: string }> = [];

  const auditSaved = () => auditLog(tenantId, 'create', 'batch', null, null, {
    txnType,
    savedCount: new Set(savedTxns.map((t) => t.id)).size,
    createdContacts: createdContacts.length,
  }, userId);

  /**
   * This shape posts row by row, each in its own database transaction, so a
   * refusal at row N leaves rows 1..N-1 in the books. The refusal keeps its
   * status, code and message and gains details saying exactly which rows
   * were saved, so the caller can take them out of the grid before a retry
   * (a second Save All must not post them again). The rows saved are
   * audited as a batch even though the request fails.
   */
  const rowFailure = async (err: unknown, failedRowNumbers: number[]): Promise<unknown> => {
    const saved = {
      savedRowNumbers: savedTxns.map((t) => t.rowNumber),
      failedRowNumber: failedRowNumbers[0] ?? null,
      failedRowNumbers,
      savedCount: new Set(savedTxns.map((t) => t.id)).size,
      transactions: savedTxns,
      createdContacts,
    };
    if (savedTxns.length > 0) {
      try { await auditSaved(); } catch { /* the posting error below matters more */ }
    }
    if (err instanceof AppError) {
      return new AppError(err.statusCode, err.message, err.code, { ...(err.details ?? {}), ...saved });
    }
    // Not an AppError (a schema or database error): unchanged when nothing
    // was saved; otherwise the caller must still learn which rows were.
    if (savedTxns.length === 0) return err;
    const message = err instanceof Error && err.message ? err.message : 'The row could not be saved.';
    return new AppError(err instanceof ZodError ? 400 : 500, message, 'BATCH_ROW_FAILED', saved);
  };

  // Process each valid row
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const vr = validation.rows[i]!;
    if (vr.status === 'invalid' && !options.skipInvalid) continue;
    if (vr.status === 'invalid' && options.skipInvalid) continue;
    try {

      let contactId = vr.resolvedContactId;
      const accountId = vr.resolvedAccountId;

      // Auto-create contact if needed
      if (!contactId && vr.newContact && options.autoCreateContacts) {
        const [newContact] = await db.insert(contacts).values({
          tenantId,
          contactType: vr.newContact.contactType as any,
          displayName: vr.newContact.displayName,
        }).returning();
        if (newContact) {
          contactId = newContact.id;
          createdContacts.push({ displayName: newContact.displayName, id: newContact.id });
        }
      }

      const amount = String(row.amount || '0');
      // Each service returns a different concrete transaction-record type;
      // they all share the `id` + `txnNumber` shape we read below. Use
      // the minimal contract so callers stay loosely coupled to the
      // service return signatures. `undefined` initial — not all switch
      // cases below assign, and the post-switch `if (txn)` skips unset
      // rows.
      let txn: { id: string; txnNumber: string | null } | undefined;

      switch (txnType) {
        case 'expense':
        case 'credit_card_charge':
          // Use the multi-line `lines[]` form so the per-row tag
          // round-trips — the single-line shortcut on CreateExpenseInput
          // does not carry a tagId field.
          txn = await expenseService.createExpense(tenantId, {
            txnDate: row.date!,
            // Ref No. column (check / receipt #) — was silently dropped.
            txnNumber: row.refNo?.trim() || undefined,
            contactId: contactId || undefined,
            payFromAccountId: contextAccountId!,
            lines: [{
              expenseAccountId: accountId!,
              amount,
              description: row.memo,
              tagId: row.tagId ?? null,
            }],
            memo: row.memo,
          }, userId, companyId);
          break;

        case 'deposit':
          txn = await depositService.createDeposit(tenantId, {
            txnDate: row.date!,
            depositToAccountId: contextAccountId!,
            // Deposits carry the payer per line; the Received From column
            // was previously dropped on save.
            lines: [{ accountId: accountId!, amount, description: row.memo, tagId: row.tagId ?? null, contactId: contactId || null }],
            memo: row.memo,
          }, userId, companyId);
          break;

        case 'credit_card_credit':
          // DR: CC account, CR: Expense account (reversal)
          txn = await ledger.postTransaction(tenantId, {
            txnType: 'customer_refund',
            txnDate: row.date!,
            contactId: contactId || undefined,
            memo: row.memo,
            total: amount,
            lines: [
              { accountId: contextAccountId!, debit: amount, credit: '0', tagId: row.tagId ?? null },
              { accountId: accountId!, debit: '0', credit: amount, tagId: row.tagId ?? null },
            ],
          }, userId, companyId);
          break;

        case 'invoice':
          txn = await invoiceService.createInvoice(tenantId, {
            txnDate: row.date!,
            contactId: contactId!,
            dueDate: row.dueDate,
            // Invoice No. column: a typed number is the invoice's number
            // (empty = the next automatic number). It was silently dropped.
            txnNumber: row.invoiceNo?.trim() || undefined,
            lines: [{
              accountId: accountId!,
              description: row.description || row.memo || undefined,
              quantity: '1',
              unitPrice: amount,
              tagId: row.tagId ?? null,
            }],
            memo: row.memo,
          }, userId, companyId);
          break;

        case 'bill':
          txn = await billService.createBill(tenantId, {
            contactId: contactId!,
            txnDate: row.date!,
            dueDate: row.dueDate,
            vendorInvoiceNumber: row.invoiceNo,
            memo: row.memo,
            lines: [{
              accountId: accountId!,
              description: row.description || row.memo || undefined,
              amount,
              tagId: row.tagId ?? null,
            }],
          }, userId, companyId);
          break;

        case 'credit_memo':
          txn = await creditMemoService.createCreditMemo(tenantId, {
            txnDate: row.date!,
            contactId: contactId!,
            lines: [{
              accountId: accountId!,
              description: row.description || row.memo || undefined,
              quantity: '1',
              unitPrice: amount,
              tagId: row.tagId ?? null,
            }],
            memo: row.memo,
          }, userId, companyId);
          break;

        case 'journal_entry':
          // Group handled separately below
          break;

        case 'customer_payment': {
          // Through the receive-payment service, like the Receive Payment
          // screen: Dr the deposit account, Cr A/R, and the payment applied to
          // the invoice its Invoice No. names. A bare ledger post left the
          // invoice open and unpaid.
          const paid = lenientDecimal(row.amount);
          const applications: Array<{ invoiceId: string; amount: string; expectedBalanceDue: string }> = [];
          if (vr.resolvedInvoiceId) {
            // The balance as it is now: an earlier row of this batch may have
            // paid part of the invoice. What does not fit stays a credit.
            const open = await paymentService.getOpenInvoicesForCustomer(tenantId, contactId!, companyId);
            const inv = open.find((o) => o.id === vr.resolvedInvoiceId);
            const apply = inv ? Decimal.min(paid, new Decimal(inv.balanceDue)) : new Decimal(0);
            if (inv && apply.greaterThan(0)) {
              applications.push({ invoiceId: inv.id, amount: apply.toFixed(2), expectedBalanceDue: inv.balanceDueExact });
            }
          }
          txn = await paymentService.receivePayment(tenantId, {
            customerId: contactId!,
            date: row.date!,
            amount: paid.toFixed(2),
            depositTo: contextAccountId!,
            refNo: row.refNo?.trim() || undefined,
            memo: row.memo,
            applications,
          }, userId, companyId);
          break;
        }
      }

      if (txn) {
        savedTxns.push({ id: txn.id, txnNumber: txn.txnNumber, rowNumber: row.rowNumber });
      }
    } catch (err) {
      throw await rowFailure(err, [row.rowNumber]);
    }
  }

  // Handle journal entries grouped by date+refNo
  if (txnType === 'journal_entry') {
    const groups = new Map<string, BatchRow[]>();
    for (const row of rows) {
      const vr = validation.rows.find((r) => r.rowNumber === row.rowNumber);
      if (vr?.status === 'invalid') continue;
      const key = `${row.date}|${row.refNo || `auto-${row.rowNumber}`}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    }

    for (const [, groupRows] of groups) {
      const lines = [];
      for (const row of groupRows) {
        const vr = validation.rows.find((r) => r.rowNumber === row.rowNumber);
        lines.push({
          accountId: vr?.resolvedAccountId || '',
          debit: String(row.debit || '0'),
          credit: String(row.credit || '0'),
          description: row.memo || row.description,
          tagId: row.tagId ?? null,
        });
      }

      // The batch JE grid has no name column: the A/R / A/P name rule
      // (U-58) is not applied to it.
      let txn: { id: string; txnNumber: string | null };
      try {
        txn = await journalEntryService.createJournalEntry(tenantId, {
          txnDate: groupRows[0]!.date!,
          memo: groupRows[0]!.memo,
          lines,
        }, userId, companyId, { arApNames: false });
      } catch (err) {
        throw await rowFailure(err, groupRows.map((r) => r.rowNumber));
      }

      for (const row of groupRows) {
        savedTxns.push({ id: txn.id, txnNumber: txn.txnNumber, rowNumber: row.rowNumber });
      }
    }
  }

  // Audit log for batch
  await auditSaved();

  return {
    // Transactions, not rows: a journal entry's lines share one id.
    savedCount: new Set(savedTxns.map((t) => t.id)).size,
    skippedCount: rows.length - savedTxns.length,
    createdContacts,
    transactions: savedTxns,
  };
}

// ─── CSV Parsing ─────────────────────────────────────────────────

/**
 * Splits CSV text into records (RFC 4180): quoted fields may hold the
 * delimiter, doubled quotes and line breaks; CRLF, LF and CR all end a
 * record. A UTF-8 byte-order mark is dropped; blank records are skipped.
 * An unterminated quote is a 400 CSV_MALFORMED naming the record it starts
 * in. The delimiter is a tab when the header line has one, else a comma.
 */
export function parseCsvRecords(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let headerEnd = 0;
  for (let q = false; headerEnd < src.length; headerEnd++) {
    const ch = src[headerEnd];
    if (ch === '"') q = !q;
    else if (!q && (ch === '\n' || ch === '\r')) break;
  }
  const delim = src.slice(0, headerEnd).includes('\t') ? '\t' : ',';

  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let inQuotes = false;
  let quoteStartRecord = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      quoteStartRecord = records.length + 1;
    } else if (ch === delim) {
      record.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      record.push(field.trim());
      records.push(record);
      record = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw AppError.badRequest(
      `The CSV file has a quoted field that never ends (it starts on line ${quoteStartRecord} of the file's records).`,
      'CSV_MALFORMED',
    );
  }
  if (field !== '' || record.length > 0) {
    record.push(field.trim());
    records.push(record);
  }
  return records.filter((r) => r.some((f) => f !== ''));
}

export function parseCsv(csvText: string, txnType: string, columnMapping?: Record<string, number>): BatchRow[] {
  const records = parseCsvRecords(csvText);
  if (records.length < 2) throw AppError.badRequest('The CSV file needs a header row and at least one data row.', 'CSV_EMPTY');
  if (records.length - 1 > BATCH_MAX_ROWS) {
    throw AppError.badRequest(
      `The CSV file has ${records.length - 1} data rows; a batch can have at most ${BATCH_MAX_ROWS}. Split the file and import it in parts.`,
      'CSV_TOO_MANY_ROWS',
    );
  }

  const headers = records[0]!.map((h) => h.toLowerCase());

  // Auto-map columns if no mapping provided
  const mapping = columnMapping || autoMapColumns(headers, txnType);

  const rows: BatchRow[] = [];
  for (let i = 1; i < records.length; i++) {
    const cols = records[i]!;

    const getCol = (key: string) => {
      const idx = mapping[key];
      return idx !== undefined ? cols[idx] : undefined;
    };

    rows.push({
      rowNumber: i,
      date: normalizeDate(getCol('date') || ''),
      refNo: getCol('ref_no') || getCol('ref') || undefined,
      contactName: getCol('payee') || getCol('customer') || getCol('contact') || getCol('received_from') || getCol('name') || undefined,
      accountName: getCol('account') || getCol('category') || undefined,
      memo: getCol('memo') || getCol('description') || undefined,
      amount: parseAmount(getCol('amount')),
      debit: parseAmount(getCol('debit')),
      credit: parseAmount(getCol('credit')),
      description: getCol('description') || undefined,
      dueDate: normalizeDate(getCol('due_date') || ''),
      invoiceNo: getCol('invoice_no') || getCol('invoice') || undefined,
    });
  }

  return rows;
}

function autoMapColumns(headers: string[], txnType: string): Record<string, number> {
  const mapping: Record<string, number> = {};
  const aliases: Record<string, string[]> = {
    date: ['date', 'txn_date', 'transaction date', 'trans date', 'posted date'],
    ref_no: ['ref', 'ref no', 'ref_no', 'reference', 'check no', 'check #', 'num'],
    payee: ['payee', 'vendor', 'paid to', 'name', 'customer', 'received from'],
    account: ['account', 'category', 'expense account', 'revenue account', 'gl account'],
    memo: ['memo', 'description', 'note', 'notes', 'detail'],
    amount: ['amount', 'total', 'payment', 'deposit', 'charge'],
    debit: ['debit', 'dr'],
    credit: ['credit', 'cr'],
    due_date: ['due date', 'due_date'],
    invoice_no: ['invoice', 'invoice no', 'invoice_no', 'inv #'],
  };

  for (const [key, names] of Object.entries(aliases)) {
    for (let i = 0; i < headers.length; i++) {
      if (names.includes(headers[i]!)) {
        mapping[key] = i;
        break;
      }
    }
  }

  return mapping;
}

function normalizeDate(raw: string): string {
  if (!raw) return '';
  // Try ISO
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  // Try MM/DD/YYYY
  const mdy = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (mdy) return `${mdy[3]}-${mdy[1]!.padStart(2, '0')}-${mdy[2]!.padStart(2, '0')}`;
  // Try YYYY/MM/DD
  const ymd = raw.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (ymd) return `${ymd[1]}-${ymd[2]!.padStart(2, '0')}-${ymd[3]!.padStart(2, '0')}`;
  return raw;
}

/**
 * A CSV amount as an exact decimal STRING (U-73), never a float: currency
 * signs, thousands separators and spaces dropped, "(12.50)" and "12.50-"
 * become "-12.50", ".5" becomes "0.5", the digits otherwise as written. No
 * rounding: a third decimal stays for the client to round (Q-232). An empty
 * cell is undefined; text that is not a number comes back trimmed, as it
 * was, so row validation names it.
 */
export function parseAmount(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  let cleaned = text.replace(/[$£€,\s]/g, '');
  let negative = false;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) { negative = true; cleaned = cleaned.slice(1, -1); }
  if (cleaned.endsWith('-')) { negative = !negative; cleaned = cleaned.slice(0, -1); }
  if (cleaned.startsWith('-')) { negative = !negative; cleaned = cleaned.slice(1); }
  else if (cleaned.startsWith('+')) cleaned = cleaned.slice(1);
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(cleaned)) return text;
  const [intPart = '', frac = ''] = cleaned.split('.');
  const int = intPart.replace(/^0+(?=\d)/, '') || '0';
  const value = frac ? `${int}.${frac}` : int;
  return negative && !/^0(\.0*)?$/.test(value) ? `-${value}` : value;
}
