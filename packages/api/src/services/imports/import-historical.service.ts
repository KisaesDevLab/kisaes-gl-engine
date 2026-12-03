// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Historical posting of a staged package (U-276, imports-historical-v1;
 * ClientLedger P35.1). The commit of a qbd_sdk batch: inside the batch job's
 * ONE database transaction, under the company import lock, the write fence
 * and the job's closed-period context:
 *
 *   1. lists, in the staged (dependency) order: accounts, tag groups and tags,
 *      terms, contacts (jobs fold into their customer), sales tax items,
 *      groups and codes, items. Each is matched (system role, number, name)
 *      or created, stamped with the batch, and its external id recorded
 *      (U-275 kinds: account, contact, item, tag, tag_group);
 *   2. every transaction through ledger.postTransaction in historical mode:
 *      lines exactly as staged (no default tags, no costing, numbers kept);
 *      the typed set as documents, every other type as a journal entry
 *      labelled with its source type; a void posts as void with no lines; a
 *      zero-amount transaction posts with its links. Lines on an inventory
 *      asset account post to "Inventory before conversion". Sales documents
 *      take their tax rows as given (never recomputed); paid and adjustment
 *      rows become sales tax payment lines on their transaction;
 *   3. links (applications with discounts, credits used, deposits), each
 *      checked (ends, customer or vendor, never over-applied), then the open
 *      balance and status of each typed document;
 *   4. opening stock per item at the package's last date from its
 *      inventory_valuation controls, exactly (IMPORT_VALUATION_MISMATCH),
 *      as given (U-311: value at quantity 0, opposite signs, no correction,
 *      no residual); then the company's inventory freeze date = that date.
 *
 * Any refusal throws an AppError with details.rowNumber (1-based within its
 * part), part, seq and sourceId, never a name or an amount; the job rolls all
 * of it back and marks the batch failed with the code and row.
 */

import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import {
  IMPORT_HISTORICAL_MAX_TXNS, importStagedRowSchemas,
  type ImportStagedListRow, type ImportStagedTxnRow, type ImportStagedLinkRow, type ImportStagedControlRow, type ImportCommitResult,
} from '@kis-books/shared';
import type { DbOrTx, Tx } from '../../db/index.js';
import {
  accounts, companies, contacts, items, tags, tagGroups, transactions, importRows, paymentApplications, billPaymentApplications,
  vendorCreditApplications, depositLines, salesTaxAgencies, salesTaxItems, salesTaxGroupMembers, salesTaxCodes,
  salesTaxPaymentLines, inventoryMovements, reconciliations, reconciliationLines,
} from '../../db/schema/index.js';
import { BANK_DETAIL_TYPES } from '../bank-account-types.js';
import { pgArray } from './import-undo.service.js';
import { AppError } from '../../utils/errors.js';
import { auditLog } from '../../middleware/audit.js';
import { postTransaction, assertWholeCentAmount } from '../ledger.service.js';
import { findSystemAccountId } from '../system-accounts.service.js';
import { recordExternalIds, type ExternalIdEntry, type RecordResult } from './import-external-ids.service.js';
import { historyAccount, inventoryAssetAccountIds, type CommitSessionContext } from './imports.service.js';

type PartType = 'lists' | 'txns' | 'links' | 'controls';

/** transactions.source of what a historical package posted; source_id is the source's transaction id. */
export const HISTORICAL_SOURCE = 'import_historical';

const SALES_TYPES = new Set(['invoice', 'credit_memo', 'cash_sale']);
const AR_TYPES = new Set(['invoice', 'credit_memo', 'customer_payment']);
const AP_TYPES = new Set(['bill', 'vendor_credit', 'bill_payment']);
const FETCH_CHUNKS = 8;
const STAMP_EVERY = 1000;
const LINK_INSERT = 500;

const D = (v: string | number | Decimal | null | undefined) => new Decimal(v === null || v === undefined || v === '' ? '0' : v);

/** Where a staged row sits: its part, 0-based index in the part (all chunks, by seq), chunk seq and index in the chunk. */
interface RowAt { part: PartType; index: number; seq: number; rowInChunk: number; sourceId?: string }

function rowDetails(at: RowAt): Record<string, unknown> {
  return { rowNumber: at.index + 1, part: at.part, seq: at.seq, rowInChunk: at.rowInChunk, ...(at.sourceId ? { sourceId: at.sourceId } : {}) };
}

/** A refusal naming the row (code and position only: the stored batch error never carries a name or an amount). */
function rowError(status: number, code: string, message: string, at: RowAt, extra: Record<string, unknown> = {}): AppError {
  return new AppError(status, message, code, { ...extra, ...rowDetails(at) });
}

/** Re-throws an error from posting a row with the row's position added. */
function atRow(e: unknown, at: RowAt): never {
  if (e instanceof AppError) {
    if (typeof e.details?.['rowNumber'] === 'number' && e.details?.['part']) throw e;
    throw new AppError(e.statusCode, e.message, e.code ?? 'IMPORT_POST_FAILED', { ...(e.details ?? {}), ...rowDetails(at) });
  }
  throw new AppError(500, 'A row of the package could not be posted.', 'IMPORT_POST_FAILED', rowDetails(at));
}

/** Streams a part's rows in seq order, a few chunks at a time, each re-checked against its strict schema. */
async function* stagedRows<T>(tx: Tx, sessionId: string, part: PartType): AsyncGenerator<{ row: T; at: RowAt }> {
  const schema = importStagedRowSchemas[part];
  let after = -1;
  let index = 0;
  for (;;) {
    const chunks = await tx.select({ rowNo: importRows.rowNo, data: importRows.data }).from(importRows)
      .where(and(eq(importRows.sessionId, sessionId), gt(importRows.rowNo, after), sql`${importRows.data}->>'type' = ${part}`))
      .orderBy(asc(importRows.rowNo)).limit(FETCH_CHUNKS);
    if (chunks.length === 0) return;
    for (const c of chunks) {
      after = c.rowNo;
      const rows = ((c.data as { rows?: unknown[] } | null)?.rows ?? []);
      for (let i = 0; i < rows.length; i++) {
        const at: RowAt = { part, index, seq: c.rowNo, rowInChunk: i };
        const parsed = schema.safeParse(rows[i]);
        if (!parsed.success) {
          throw rowError(422, 'IMPORT_STAGE_ROW_INVALID', 'A staged row does not have the documented shape.', at,
            { errors: parsed.error.issues.slice(0, 20).map((x) => ({ path: x.path.join('.'), code: x.code })) });
        }
        index++;
        yield { row: parsed.data as T, at };
      }
    }
  }
}

/** The package's counts and flags a commit checks before the 202 and again in the job. */
export interface PackageFacts { txns: number; inventoryParts: boolean; valuation: boolean }

export async function packageFacts(ex: DbOrTx, sessionId: string): Promise<PackageFacts> {
  const r = await ex.execute(sql`
    SELECT COALESCE(SUM(jsonb_array_length(r.data->'rows')) FILTER (WHERE r.data->>'type' = 'txns'), 0)::int AS txns,
      COALESCE(bool_or(r.data->>'type' = 'lists' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'rows') e
        WHERE e->>'kind' = 'item' AND e->>'itemType' = 'inventory_part')), false) AS parts,
      COALESCE(bool_or(r.data->>'type' = 'controls' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'rows') e
        WHERE e->>'kind' = 'inventory_valuation')), false) AS valuation
    FROM import_rows r WHERE r.session_id = ${sessionId}::uuid`);
  const row = (r.rows as Array<{ txns: number; parts: boolean; valuation: boolean }>)[0];
  return { txns: row?.txns ?? 0, inventoryParts: row?.parts === true, valuation: row?.valuation === true };
}

/** 422 IMPORT_TOO_MANY_TRANSACTIONS {count, max} above IMPORT_HISTORICAL_MAX_TXNS (Q-P351n). */
export function assertTxnCap(count: number): void {
  if (count > IMPORT_HISTORICAL_MAX_TXNS) {
    throw AppError.unprocessableEntity(`This package has ${count} transactions, more than one import takes (${IMPORT_HISTORICAL_MAX_TXNS}).`,
      'IMPORT_TOO_MANY_TRANSACTIONS', { count, max: IMPORT_HISTORICAL_MAX_TXNS });
  }
}

interface TaxItemRef { id: string; kind: 'item' | 'group'; rate: string | null; agencyId: string | null }
interface ItemRef { id: string | null; itemType: string }
interface TermsRef { name: string; dueDays?: number }
interface PostedTxn {
  id: string; type: string; date: string; voided: boolean; contactId: string | null; total: Decimal;
  /** A/R (debit − credit) and A/P (credit − debit) per contact. */
  ar: Map<string, Decimal>; ap: Map<string, Decimal>;
}

export interface HistoricalInput {
  sessionId: string;
  sourceSystem: string;
  sourceScope: string;
  /** The package's last transaction date (L): opening stock is dated it. */
  lastDate: string | null;
  /** The batch's options.accountMap, keyed by an account row's sourceId: an account id of the company, or "create". */
  accountMap?: Record<string, string>;
}

/**
 * Posts the package (see the module comment). Runs inside the batch job's
 * transaction (ctx.tx) and its runAsImportJob marker (postTransaction's
 * historical mode needs it).
 */
export async function commitHistoricalPackage(ctx: CommitSessionContext, input: HistoricalInput): Promise<ImportCommitResult> {
  const { tx, tenantId, companyId, userId, batchId } = ctx;
  const facts = await packageFacts(tx, input.sessionId);
  assertTxnCap(facts.txns);
  const externalIds: ExternalIdEntry[] = [];
  const counts: Record<string, number> = {};
  const bump = (k: string, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };

  // ── 1. Lists ────────────────────────────────────────────────────
  ctx.progress('lists', 0, 0);
  const acct = new Map<string, string>();
  const tagGroupIds = new Map<string, string>();
  const tagIds = new Map<string, string>();
  const terms = new Map<string, TermsRef>();
  const contactIds = new Map<string, string>();
  const names = new Set<string>();
  const taxItems = new Map<string, TaxItemRef>();
  const taxCodes = new Map<string, string>();
  const itemRefs = new Map<string, ItemRef>();
  const agencyByVendor = new Map<string, string>();

  const scopeAccts = or(eq(accounts.companyId, companyId), isNull(accounts.companyId));
  const known = await tx.select({ id: accounts.id, number: accounts.accountNumber, name: accounts.name, type: accounts.accountType })
    .from(accounts).where(and(eq(accounts.tenantId, tenantId), scopeAccts)).orderBy(asc(accounts.createdAt), asc(accounts.id));
  const byNumber = new Map<string, string>();
  const byNameType = new Map<string, string>();
  for (const a of known) {
    if (a.number && !byNumber.has(a.number)) byNumber.set(a.number, a.id);
    const k = `${a.type}:${a.name.trim().toLowerCase()}`;
    if (!byNameType.has(k)) byNameType.set(k, a.id);
  }
  const knownContacts = await tx.select({ id: contacts.id, name: contacts.displayName, type: contacts.contactType }).from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), or(eq(contacts.companyId, companyId), isNull(contacts.companyId))))
    .orderBy(asc(contacts.createdAt), asc(contacts.id));
  const contactByName = new Map<string, { id: string; type: string }>();
  for (const c of knownContacts) {
    const k = c.name.trim().toLowerCase();
    if (!contactByName.has(k)) contactByName.set(k, { id: c.id, type: c.type });
  }
  const claimed = new Set<string>();
  // Records the batch creates inactive are made active (so history and the item checks can use them) and turned
  // inactive at the end of the commit. A record the company already had keeps its own state.
  const inactive = { accounts: [] as string[], contacts: [] as string[], items: [] as string[], tags: [] as string[], taxItems: [] as string[], taxCodes: [] as string[] };
  const { create: createItem } = await import('../items.service.js');

  const need = <T>(map: Map<string, T>, ref: string, at: RowAt, field: string): T => {
    const v = map.get(ref);
    if (v === undefined) {
      throw rowError(422, 'IMPORT_REF_MISSING', `The row names a ${field} that is not staged before it.`, at, { field });
    }
    return v;
  };
  const ensureAgency = async (vendorId: string): Promise<string> => {
    const known2 = agencyByVendor.get(vendorId);
    if (known2) return known2;
    await tx.insert(salesTaxAgencies).values({ tenantId, companyId, vendorId }).onConflictDoNothing();
    const [ag] = await tx.select({ id: salesTaxAgencies.id }).from(salesTaxAgencies)
      .where(and(eq(salesTaxAgencies.companyId, companyId), eq(salesTaxAgencies.vendorId, vendorId))).limit(1);
    agencyByVendor.set(vendorId, ag!.id);
    return ag!.id;
  };
  const listRowInvalid = (at: RowAt, field: string, message: string) =>
    rowError(422, 'IMPORT_LIST_ROW_INVALID', message, at, { field });

  for await (const { row: r, at } of stagedRows<ImportStagedListRow>(tx, input.sessionId, 'lists')) {
    at.sourceId = r.sourceId;
    try {
      switch (r.kind) {
        case 'account': {
          let id: string | undefined;
          // The batch's accountMap, keyed by the account's sourceId: an account of the company, or "create".
          const mapped = input.accountMap?.[r.sourceId];
          if (mapped && mapped !== 'create') {
            id = mapped;
            bump('accountsMapped');
          } else if (r.systemRole && mapped !== 'create') {
            id = (await findSystemAccountId(tenantId, r.systemRole, tx)) ?? undefined;
            if (!id) {
              const [ins] = await tx.insert(accounts).values({
                tenantId, companyId, accountNumber: r.number ?? null, name: r.name, accountType: r.accountType, detailType: r.systemRole,
                isSystem: true, systemTag: r.systemRole, importBatchId: batchId,
              }).returning({ id: accounts.id });
              id = ins!.id;
              bump('accountsCreated');
            } else bump('accountsMatched');
          } else {
            // An account the company already had, by number, else by name and type; each is claimed once, so two
            // source accounts with the same name (sub-accounts of different parents) never merge. Never one this
            // batch created.
            const nameKey = `${r.accountType}:${r.name.trim().toLowerCase()}`;
            const byNum = mapped !== 'create' && r.number ? byNumber.get(r.number) : undefined;
            const byName = mapped !== 'create' && !byNum ? byNameType.get(nameKey) : undefined;
            id = byNum ?? (byName && !claimed.has(byName) ? byName : undefined);
            if (id) {
              claimed.add(id);
              bump('accountsMatched');
            } else {
              const parentId = r.parentRef ? need(acct, r.parentRef, at, 'parentRef') : null;
              const detailType = r.qbType === 'Bank' ? 'bank' : r.qbType === 'CreditCard' ? 'credit_card' : null;
              const [ins] = await tx.insert(accounts).values({
                tenantId, companyId, accountNumber: r.number ?? null, name: r.name, accountType: r.accountType, detailType,
                parentId, importBatchId: batchId,
              }).returning({ id: accounts.id });
              id = ins!.id;
              if (!r.active) inactive.accounts.push(id);
              bump('accountsCreated');
            }
          }
          acct.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'account', entityId: id });
          break;
        }
        case 'tag_group': {
          const [found] = await tx.select({ id: tagGroups.id }).from(tagGroups).where(and(eq(tagGroups.tenantId, tenantId),
            or(eq(tagGroups.companyId, companyId), isNull(tagGroups.companyId)), sql`lower(${tagGroups.name}) = ${r.name.toLowerCase()}`)).limit(1);
          const id = found?.id ?? (await tx.insert(tagGroups).values({ tenantId, companyId, name: r.name, importBatchId: batchId })
            .returning({ id: tagGroups.id }))[0]!.id;
          tagGroupIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'tag_group', entityId: id });
          break;
        }
        case 'tag': {
          const groupId = need(tagGroupIds, r.groupRef, at, 'groupRef');
          const [found] = await tx.select({ id: tags.id }).from(tags).where(and(eq(tags.tenantId, tenantId), eq(tags.groupId, groupId),
            sql`lower(${tags.name}) = ${r.name.toLowerCase()}`)).limit(1);
          const id = found?.id ?? (await tx.insert(tags).values({ tenantId, companyId, groupId, name: r.name, importBatchId: batchId })
            .returning({ id: tags.id }))[0]!.id;
          if (!found) {
            bump('tagsCreated');
            if (!r.active) inactive.tags.push(id);
          }
          tagIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'tag', entityId: id });
          break;
        }
        case 'terms':
          terms.set(r.sourceId, { name: r.name, ...(!r.dateDriven && r.dueDays !== undefined ? { dueDays: r.dueDays } : {}) });
          break;
        case 'payment_method':
          bump('paymentMethodsNotKept');
          break;
        case 'contact': {
          const t = r.termsRef ? need(terms, r.termsRef, at, 'termsRef') : null;
          const hit = contactByName.get(r.displayName.trim().toLowerCase());
          let id: string;
          if (hit) {
            id = hit.id;
            if (hit.type !== r.contactType && hit.type !== 'both') {
              await tx.update(contacts).set({ contactType: 'both', updatedAt: new Date() }).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)));
              hit.type = 'both';
            }
            bump('contactsMatched');
          } else {
            const [ins] = await tx.insert(contacts).values({
              tenantId, companyId, contactType: r.contactType, displayName: r.displayName, companyName: r.companyName ?? null,
              defaultPaymentTerms: t?.name ?? null, defaultTermsDays: t?.dueDays ?? null, importBatchId: batchId,
            }).returning({ id: contacts.id });
            id = ins!.id;
            if (!r.active) inactive.contacts.push(id);
            contactByName.set(r.displayName.trim().toLowerCase(), { id, type: r.contactType });
            bump('contactsCreated');
          }
          if (r.taxAgency) await ensureAgency(id);
          contactIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'contact', entityId: id });
          break;
        }
        case 'job': {
          const id = need(contactIds, r.customerRef, at, 'customerRef');
          contactIds.set(r.sourceId, id);
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'contact', entityId: id });
          bump('jobsFolded');
          break;
        }
        case 'name':
          names.add(r.sourceId);
          bump('namesWithoutContact');
          break;
        case 'tax_rate': {
          const rate = D(r.ratePercent).div(100);
          if (rate.decimalPlaces() > 6 || rate.isNegative() || rate.greaterThanOrEqualTo(10)) {
            throw listRowInvalid(at, 'ratePercent', 'The tax rate has more places than the engine keeps, or is out of range.');
          }
          const agencyId = r.agencyRef ? await ensureAgency(need(contactIds, r.agencyRef, at, 'agencyRef')) : null;
          const [found] = await tx.select({ id: salesTaxItems.id, kind: salesTaxItems.kind, rate: salesTaxItems.rate, agencyId: salesTaxItems.agencyId })
            .from(salesTaxItems).where(and(eq(salesTaxItems.companyId, companyId), isNull(salesTaxItems.legacyRate),
              sql`lower(${salesTaxItems.name}) = ${r.name.toLowerCase()}`)).limit(1);
          if (found && found.kind !== 'item') throw listRowInvalid(at, 'name', 'A sales tax group already has this name.');
          const ref: TaxItemRef = found
            ? { id: found.id, kind: 'item', rate: found.rate, agencyId: found.agencyId }
            : { id: (await tx.insert(salesTaxItems).values({ tenantId, companyId, kind: 'item', name: r.name, rate: rate.toFixed(6), agencyId })
              .returning({ id: salesTaxItems.id }))[0]!.id, kind: 'item', rate: rate.toFixed(6), agencyId };
          if (!found) {
            bump('taxItemsCreated');
            if (!r.active) inactive.taxItems.push(ref.id);
          }
          taxItems.set(r.sourceId, ref);
          break;
        }
        case 'tax_group': {
          const members = r.memberRefs.map((m) => need(taxItems, m, at, 'memberRefs'));
          if (members.length > 10 || members.some((m) => m.kind !== 'item') || new Set(members.map((m) => m.id)).size !== members.length) {
            throw listRowInvalid(at, 'memberRefs', 'A sales tax group has 1 to 10 different sales tax items.');
          }
          const [found] = await tx.select({ id: salesTaxItems.id, kind: salesTaxItems.kind }).from(salesTaxItems)
            .where(and(eq(salesTaxItems.companyId, companyId), isNull(salesTaxItems.legacyRate),
              sql`lower(${salesTaxItems.name}) = ${r.name.toLowerCase()}`)).limit(1);
          if (found && found.kind !== 'group') throw listRowInvalid(at, 'name', 'A sales tax item already has this name.');
          let id = found?.id;
          if (!id) {
            id = (await tx.insert(salesTaxItems).values({ tenantId, companyId, kind: 'group', name: r.name })
              .returning({ id: salesTaxItems.id }))[0]!.id;
            await tx.insert(salesTaxGroupMembers).values(members.map((m, i) => ({ tenantId, companyId, groupId: id!, itemId: m.id, sortOrder: i })));
            bump('taxGroupsCreated');
            if (!r.active) inactive.taxItems.push(id);
          }
          taxItems.set(r.sourceId, { id, kind: 'group', rate: null, agencyId: null });
          break;
        }
        case 'tax_code': {
          const [found] = await tx.select({ id: salesTaxCodes.id }).from(salesTaxCodes)
            .where(and(eq(salesTaxCodes.companyId, companyId), sql`lower(${salesTaxCodes.code}) = ${r.code.toLowerCase()}`)).limit(1);
          const id = found?.id ?? (await tx.insert(salesTaxCodes).values({ tenantId, companyId, code: r.code, name: r.name, taxable: r.taxable })
            .returning({ id: salesTaxCodes.id }))[0]!.id;
          if (!found && !r.active) inactive.taxCodes.push(id);
          taxCodes.set(r.sourceId, id);
          break;
        }
        case 'item': {
          for (const f of ['salesPrice', 'purchaseCost'] as const) {
            if (r[f] !== undefined && D(r[f]).decimalPlaces() > 4) throw listRowInvalid(at, f, 'A price has more than 4 decimal places.');
          }
          const [found] = await tx.select({ id: items.id, companyId: items.companyId, itemType: items.itemType }).from(items)
            .where(and(eq(items.tenantId, tenantId), eq(items.name, r.name))).limit(1);
          if (found && found.companyId && found.companyId !== companyId) throw listRowInvalid(at, 'name', 'Another company has an item with this name.');
          if (found) {
            itemRefs.set(r.sourceId, { id: found.id, itemType: found.itemType });
            externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'item', entityId: found.id });
            bump('itemsMatched');
            break;
          }
          const ref = (k: string | undefined, f: string) => (k ? need(acct, k, at, f) : null);
          const income = ref(r.incomeAccountRef, 'incomeAccountRef');
          const expense = ref(r.expenseAccountRef, 'expenseAccountRef');
          const asset = ref(r.assetAccountRef, 'assetAccountRef');
          const cogs = ref(r.cogsAccountRef, 'cogsAccountRef');
          const incomeAccountId = income ?? expense ?? cogs;
          if (!incomeAccountId) {
            // No account at all (a subtotal): nothing posts to it; lines naming it carry no item.
            itemRefs.set(r.sourceId, { id: null, itemType: r.itemType });
            bump('itemsWithoutAccount');
            break;
          }
          const created = await createItem(tenantId, {
            name: r.name, itemType: r.itemType, incomeAccountId,
            unitPrice: r.itemType === 'discount' && r.pricePercent ? null : (r.salesPrice ?? null),
            discountPercent: r.itemType === 'discount' ? (r.pricePercent ?? null) : null,
            purchaseCost: r.purchaseCost ?? null, expenseAccountId: expense, assetAccountId: asset, cogsAccountId: cogs,
            taxCodeId: r.taxCodeRef ? need(taxCodes, r.taxCodeRef, at, 'taxCodeRef') : null,
          } as never, userId, companyId, tx);
          const id = (created as { id: string }).id;
          await tx.update(items).set({ importBatchId: batchId }).where(and(eq(items.tenantId, tenantId), eq(items.id, id)));
          if (!r.active) inactive.items.push(id);
          itemRefs.set(r.sourceId, { id, itemType: r.itemType });
          externalIds.push({ sourceType: r.sourceType, sourceId: r.sourceId, entityKind: 'item', entityId: id });
          bump('itemsCreated');
          break;
        }
      }
    } catch (e) { atRow(e, at); }
    bump('listRows');
  }

  // ── 2. Transactions ─────────────────────────────────────────────
  const acctRows = await tx.select({ id: accounts.id, tag: accounts.systemTag, detailType: accounts.detailType }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), scopeAccts));
  const roleOf = new Map<string, 'ar' | 'ap' | 'stp'>();
  for (const a of acctRows) {
    if (a.tag === 'accounts_receivable') roleOf.set(a.id, 'ar');
    else if (a.tag === 'accounts_payable') roleOf.set(a.id, 'ap');
    else if (a.tag === 'sales_tax_payable') roleOf.set(a.id, 'stp');
  }
  const inventoryAccts = new Set(await inventoryAssetAccountIds(tx, tenantId, companyId));
  let historyInventory: string | null = null;
  let sawInventory = false;
  const posted = new Map<string, PostedTxn>();
  // U-277: every posted line the source reconciled: (transaction, line order), its account, amount and date.
  const reconciledLines: Array<{ transactionId: string; lineOrder: number; accountId: string; amount: Decimal; date: string }> = [];
  const toStamp: string[] = [];
  const stamp = async () => {
    if (toStamp.length === 0) return;
    await tx.update(transactions).set({ importBatchId: batchId })
      .where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, toStamp.splice(0))));
  };
  const resolveContact = (ref: string | undefined, at: RowAt, field: string): string | null => {
    if (!ref) return null;
    if (names.has(ref)) return null;
    return need(contactIds, ref, at, field);
  };
  let n = 0;
  for await (const { row: r, at } of stagedRows<ImportStagedTxnRow>(tx, input.sessionId, 'txns')) {
    at.sourceId = r.sourceId;
    n++;
    assertTxnCap(n);
    if (posted.has(r.sourceId)) throw rowError(422, 'IMPORT_DUPLICATE_SOURCE_ID', 'Two transactions of the package have the same id.', at);
    let entry: PostedTxn;
    try {
      entry = await postOne(r, at);
    } catch (e) { atRow(e, at); }
    posted.set(r.sourceId, entry);
    externalIds.push({ sourceType: r.origType, sourceId: r.sourceId, entityKind: 'transaction', entityId: entry.id });
    toStamp.push(entry.id);
    if (toStamp.length >= STAMP_EVERY) await stamp();
    if (n % 200 === 0) ctx.progress('transactions', n, facts.txns);
  }
  await stamp();
  ctx.progress('transactions', n, facts.txns);

  async function postOne(r: ImportStagedTxnRow, at: RowAt): Promise<PostedTxn> {
    const typed = r.type !== 'journal_entry';
    const headerContact = resolveContact(r.contactRef, at, 'contactRef');
    if ((AR_TYPES.has(r.type) || AP_TYPES.has(r.type)) && !headerContact) {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document type needs its customer or vendor.', at, { field: 'contactRef' });
    }
    const lines: Array<Record<string, unknown>> = [];
    const ar = new Map<string, Decimal>();
    const ap = new Map<string, Decimal>();
    let stp = D(0);
    let debits = D(0);
    const ownReconciled: Array<{ lineOrder: number; accountId: string; amount: Decimal }> = [];
    for (const [k, l] of r.lines.entries()) {
      const amt = D(l.amount);
      if (amt.isZero()) continue;
      if (r.voided) throw rowError(422, 'IMPORT_VOID_HAS_AMOUNTS', 'A void transaction has a line with an amount.', at, { field: `lines.${k}.amount` });
      let accountId = need(acct, l.accountRef, at, `lines.${k}.accountRef`);
      if (inventoryAccts.has(accountId)) {
        historyInventory ??= await historyAccount(ctx, 'inventory');
        accountId = historyInventory;
        sawInventory = true;
      }
      const role = roleOf.get(accountId);
      let contactId = resolveContact(l.contactRef, at, `lines.${k}.contactRef`);
      if ((role === 'ar' || role === 'ap') && !contactId) {
        if (!typed || !headerContact) {
          throw rowError(422, 'IMPORT_AR_AP_NAME_REQUIRED', 'A line on Accounts Receivable or Accounts Payable needs its customer or vendor.',
            at, { field: `lines.${k}.contactRef` });
        }
        contactId = headerContact;
      }
      if (role === 'ar') {
        if (AP_TYPES.has(r.type) || (AR_TYPES.has(r.type) && contactId !== headerContact)) {
          throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document has an Accounts Receivable line it can not carry.', at, { field: `lines.${k}` });
        }
        ar.set(contactId!, (ar.get(contactId!) ?? D(0)).plus(amt));
      } else if (role === 'ap') {
        if (AR_TYPES.has(r.type) || (AP_TYPES.has(r.type) && contactId !== headerContact)) {
          throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document has an Accounts Payable line it can not carry.', at, { field: `lines.${k}` });
        }
        ap.set(contactId!, (ap.get(contactId!) ?? D(0)).minus(amt));
      } else if (role === 'stp') {
        stp = stp.minus(amt);
      }
      // U-277: a reconciled line becomes part of its account's opening reconciliation (the posted line order is its
      // index among the posted lines); cleared but not reconciled arrives uncleared and is counted.
      if (l.reconciled === true) ownReconciled.push({ lineOrder: lines.length, accountId, amount: amt });
      else if (l.cleared === true) bump('clearedNotReconciled');
      const item = l.itemRef ? need(itemRefs, l.itemRef, at, `lines.${k}.itemRef`) : null;
      // Costing never runs on history (slice A): an inventory part is not put on the line (its stock comes from the valuation).
      const itemId = item && item.id && item.itemType !== 'inventory_part' ? item.id : null;
      if (amt.isPositive()) debits = debits.plus(amt);
      lines.push({
        accountId, debit: amt.isPositive() ? amt.toFixed() : '0', credit: amt.isNegative() ? amt.negated().toFixed() : '0',
        description: l.description ?? null, contactId, tagId: l.tagRef ? need(tagIds, l.tagRef, at, `lines.${k}.tagRef`) : null,
        ...(itemId ? { itemId, ...(l.qty !== undefined ? { quantity: l.qty } : {}), ...(l.rate !== undefined ? { unitPrice: l.rate } : {}) } : {}),
        taxCodeId: l.taxCodeRef ? need(taxCodes, l.taxCodeRef, at, `lines.${k}.taxCodeRef`) : null,
        isTaxable: l.taxable === true,
      });
    }
    const header = r.header ?? {};
    const salesTaxId = header.salesTaxRef ? need(taxItems, header.salesTaxRef, at, 'header.salesTaxRef').id : null;
    // Sales tax rows, as given (never recomputed); each under the document's sales tax (item or group) as the engine's writer files them.
    const taxRows: Array<Record<string, unknown>> = [];
    const payLines: Array<typeof salesTaxPaymentLines.$inferInsert> = [];
    if (r.tax && r.tax.length > 0) {
      if (r.voided) throw rowError(422, 'IMPORT_TAX_ROW_KIND', 'A void transaction has sales tax rows.', at, { field: 'tax' });
      let sum = D(0);
      for (const [k, t] of r.tax.entries()) {
        assertWholeCentAmount(t.amount, `tax.${k}.amount`);
        assertWholeCentAmount(t.base, `tax.${k}.base`);
        const sale = t.kind === 'sale';
        if (sale !== SALES_TYPES.has(r.type)) {
          throw rowError(422, 'IMPORT_TAX_ROW_KIND', sale ? 'Only an invoice, credit memo or sales receipt has sale tax rows.'
            : 'An invoice, credit memo or sales receipt has only sale tax rows.', at, { field: `tax.${k}.kind` });
        }
        const item = need(taxItems, t.taxItemRef, at, `tax.${k}.taxItemRef`);
        if (item.kind !== 'item') throw rowError(422, 'IMPORT_TAX_ROW_KIND', 'A tax row names a sales tax item, not a group.', at, { field: `tax.${k}.taxItemRef` });
        const agencyId = t.agencyRef ? await ensureAgency(need(contactIds, t.agencyRef, at, `tax.${k}.agencyRef`)) : item.agencyId;
        if (sale) {
          sum = sum.plus(t.amount);
          taxRows.push({ kind: 'sale', salesTaxId: salesTaxId ?? item.id, taxItemId: item.id, agencyId, rate: item.rate, base: D(t.base).toFixed(4), tax: D(t.amount).toFixed(4) });
        } else {
          sum = t.kind === 'paid' ? sum.minus(t.amount) : sum.plus(t.amount);
          payLines.push({
            tenantId, companyId, transactionId: null, taxItemId: item.id, agencyId, kind: t.kind, lineDate: r.date,
            amount: D(t.amount).toFixed(4), ...(t.kind === 'adjustment' ? { reason: 'Imported sales tax adjustment' } : {}),
          });
        }
      }
      if (!sum.equals(stp)) {
        throw rowError(422, 'IMPORT_TAX_ROWS_MISMATCH', 'The sales tax rows do not add up to what the transaction posted to Sales Tax Payable.', at, { field: 'tax' });
      }
    } else if (SALES_TYPES.has(r.type) && !stp.isZero()) {
      throw rowError(422, 'IMPORT_TAX_ROWS_MISMATCH', 'This sales document posted sales tax with no tax rows.', at, { field: 'tax' });
    }
    const arHeader = headerContact ? (ar.get(headerContact) ?? D(0)) : D(0);
    const apHeader = headerContact ? (ap.get(headerContact) ?? D(0)) : D(0);
    const total = r.voided ? D(0)
      : r.type === 'invoice' ? arHeader : r.type === 'credit_memo' ? arHeader.negated()
        : r.type === 'bill' ? apHeader : r.type === 'vendor_credit' ? apHeader.negated()
          : debits;
    if (typed && total.isNegative()) {
      throw rowError(422, 'IMPORT_TYPED_DOC_MISMATCH', 'This document\'s Accounts Receivable or Payable amount has the wrong sign for its type.', at);
    }
    const t = header.termsRef ? need(terms, header.termsRef, at, 'header.termsRef') : null;
    const doc = r.type === 'invoice' || r.type === 'credit_memo' || r.type === 'bill' || r.type === 'vendor_credit';
    const txn = await postTransaction(tenantId, {
      txnType: r.type, txnDate: r.date, txnNumber: r.number ?? null, dueDate: header.dueDate ?? null,
      status: r.voided ? 'void' : 'posted', contactId: headerContact, memo: r.memo ?? null,
      internalNotes: typed ? null : `Imported ${r.origType} (posted as a journal entry).`,
      paymentTerms: t?.name ?? null, termsDays: t?.dueDays ?? null,
      vendorInvoiceNumber: header.vendorInvoiceNumber ?? null, salesTaxId,
      total: total.toFixed(4), ...(doc ? { balanceDue: total.toFixed(4), amountPaid: '0' } : {}),
      ...(r.type === 'invoice' ? { invoiceStatus: 'sent' } : {}),
      ...(r.type === 'bill' || r.type === 'vendor_credit' ? { billStatus: 'unpaid' } : {}),
      source: HISTORICAL_SOURCE, sourceId: r.sourceId,
      lines, ...(taxRows.length > 0 ? { taxRows } : {}),
    } as never, userId, companyId, tx, { historical: true });
    const extra: Partial<typeof transactions.$inferInsert> = {};
    if (header.poNumber) extra.poNumber = header.poNumber;
    if (r.voided) extra.voidReason = 'Voided in the source books';
    if (Object.keys(extra).length > 0) {
      await tx.update(transactions).set(extra).where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txn.id)));
    }
    if (payLines.length > 0) {
      await tx.insert(salesTaxPaymentLines).values(payLines.map((p) => ({ ...p, transactionId: txn.id })));
    }
    bump(r.voided ? 'voided' : typed ? 'typed' : 'journalEntries');
    for (const x of ownReconciled) reconciledLines.push({ ...x, transactionId: txn.id, date: r.date });
    return { id: txn.id, type: r.type, date: r.date, voided: r.voided, contactId: headerContact, total, ar, ap };
  }

  // ── 3. Links ────────────────────────────────────────────────────
  const settledTo = new Map<string, Decimal>();
  const usedFrom = new Map<string, Decimal>();
  const pa: Array<typeof paymentApplications.$inferInsert> = [];
  const bpa: Array<typeof billPaymentApplications.$inferInsert> = [];
  const vca: Array<typeof vendorCreditApplications.$inferInsert> = [];
  const dl: Array<typeof depositLines.$inferInsert> = [];
  const flush = async (force = false) => {
    if (pa.length >= LINK_INSERT || (force && pa.length)) await tx.insert(paymentApplications).values(pa.splice(0));
    if (bpa.length >= LINK_INSERT || (force && bpa.length)) await tx.insert(billPaymentApplications).values(bpa.splice(0));
    if (vca.length >= LINK_INSERT || (force && vca.length)) await tx.insert(vendorCreditApplications).values(vca.splice(0));
    if (dl.length >= LINK_INSERT || (force && dl.length)) await tx.insert(depositLines).values(dl.splice(0));
  };
  let deposits = 0;
  for await (const { row: l, at } of stagedRows<ImportStagedLinkRow>(tx, input.sessionId, 'links')) {
    at.sourceId = l.fromRef;
    try {
      assertWholeCentAmount(l.amount, 'amount');
      assertWholeCentAmount(l.discount, 'discount');
      const amount = D(l.amount);
      const discount = D(l.discount);
      const settles = amount.plus(discount);
      if (settles.isZero()) { bump('linksZero'); continue; }
      const from = need(posted, l.fromRef, at, 'fromRef');
      const to = need(posted, l.toRef, at, 'toRef');
      const inTxn = l.inRef ? need(posted, l.inRef, at, 'inRef') : null;
      if (from.voided || to.voided || inTxn?.voided) throw rowError(422, 'IMPORT_LINK_VOID_END', 'A link names a void transaction.', at);
      if (l.kind === 'deposit') {
        if (to.type !== 'deposit') throw rowError(422, 'IMPORT_LINK_KIND', 'A deposit link must end at a deposit.', at, { field: 'toRef' });
        if (!discount.isZero()) throw rowError(422, 'IMPORT_LINK_KIND', 'A deposit link takes no discount.', at, { field: 'discount' });
        dl.push({ depositId: to.id, sourceTransactionId: from.id, amount: amount.toFixed(4), sortOrder: deposits++ });
        await flush();
        bump('depositLinks');
        continue;
      }
      const side = l.kind === 'ar' ? 'ar' : 'ap';
      // The customer or vendor both ends carry on the control account: credit at the source, debit (A/R) or credit (A/P) owed at the target.
      const fromAmt = (c: string) => (side === 'ar' ? from.ar : from.ap).get(c) ?? D(0);
      const toAmt = (c: string) => (side === 'ar' ? to.ar : to.ap).get(c) ?? D(0);
      const contact = [...(side === 'ar' ? to.ar : to.ap).keys()].find((c) => toAmt(c).isPositive() && fromAmt(c).isNegative());
      if (!contact) {
        throw rowError(422, 'IMPORT_LINK_CONTACT_MISMATCH', 'The two ends of a link do not share a customer or vendor on the control account.', at);
      }
      if (l.kind === 'vendor_credit' && !discount.isZero()) throw rowError(422, 'IMPORT_LINK_KIND', 'A vendor credit link takes no discount.', at, { field: 'discount' });
      if (l.kind !== 'ar') {
        // A/P applications carry no date: they are dated by the payment that made them.
        const payment = l.kind === 'ap' ? from : inTxn;
        if (!payment) throw rowError(422, 'IMPORT_LINK_IN_REQUIRED', 'A vendor credit link needs the bill payment it was applied in.', at, { field: 'inRef' });
        if (payment.date !== l.date) throw rowError(422, 'IMPORT_LINK_DATE', 'An Accounts Payable link is dated by its bill payment.', at, { field: 'date' });
      }
      const tk = `${to.id}|${contact}`;
      const fk = `${from.id}|${contact}`;
      const toSettled = (settledTo.get(tk) ?? D(0)).plus(settles);
      const fromUsed = (usedFrom.get(fk) ?? D(0)).plus(settles);
      if (toSettled.greaterThan(toAmt(contact)) || fromUsed.greaterThan(fromAmt(contact).negated())) {
        throw rowError(422, 'IMPORT_LINK_OVERAPPLIED', 'This link settles more than the document or the payment holds.', at);
      }
      settledTo.set(tk, toSettled);
      usedFrom.set(fk, fromUsed);
      if (l.kind === 'ar') {
        let discountAccountId: string | null = null;
        if (!discount.isZero()) {
          if (!l.discountAccountRef) throw rowError(422, 'IMPORT_LINK_DISCOUNT_ACCOUNT', 'A discount needs its account.', at, { field: 'discountAccountRef' });
          discountAccountId = need(acct, l.discountAccountRef, at, 'discountAccountRef');
        }
        pa.push({
          tenantId, companyId, paymentId: from.id, invoiceId: to.id, amount: amount.toFixed(4), discountAmount: discount.toFixed(4),
          discountAccountId, appliedDate: l.date, appliedInTxnId: inTxn && inTxn.id !== from.id ? inTxn.id : null,
        });
      } else if (l.kind === 'ap') {
        bpa.push({ tenantId, companyId, paymentId: from.id, billId: to.id, amount: amount.toFixed(4), discountAmount: discount.toFixed(4) });
      } else {
        vca.push({ tenantId, companyId, paymentId: inTxn!.id, creditId: from.id, billId: to.id, amount: amount.toFixed(4) });
      }
      await flush();
      bump(`${l.kind}Links`);
    } catch (e) { atRow(e, at); }
  }
  await flush(true);

  // Open balances and status of the typed documents, from the links (exact).
  ctx.progress('balances', 0, 1);
  await tx.execute(sql`
    UPDATE transactions t SET amount_paid = s.settled, balance_due = t.total - s.settled,
      invoice_status = CASE WHEN t.total - s.settled <= 0 THEN 'paid' WHEN s.settled > 0 THEN 'partial' ELSE 'sent' END,
      paid_at = CASE WHEN t.total - s.settled <= 0 THEN now() ELSE NULL END, updated_at = now()
    FROM (SELECT t2.id, COALESCE(SUM(p.amount + p.discount_amount + p.write_off_amount), 0) AS settled
          FROM transactions t2 LEFT JOIN payment_applications p ON p.invoice_id = t2.id AND p.tenant_id = t2.tenant_id AND p.voided_at IS NULL
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'invoice' AND t2.status = 'posted'
          GROUP BY t2.id) s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  await tx.execute(sql`
    UPDATE transactions t SET amount_paid = s.used, balance_due = t.total - s.used, updated_at = now()
    FROM (SELECT t2.id, COALESCE(SUM(p.amount + p.discount_amount + p.write_off_amount), 0) AS used
          FROM transactions t2 LEFT JOIN payment_applications p ON p.payment_id = t2.id AND p.tenant_id = t2.tenant_id AND p.voided_at IS NULL
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'credit_memo' AND t2.status = 'posted'
          GROUP BY t2.id) s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  await tx.execute(sql`
    UPDATE transactions t SET amount_paid = s.paid, credits_applied = s.credits, balance_due = t.total - s.paid - s.credits,
      bill_status = CASE WHEN t.total - s.paid - s.credits <= 0 THEN 'paid' WHEN s.paid + s.credits > 0 THEN 'partial' ELSE 'unpaid' END,
      updated_at = now()
    FROM (SELECT t2.id,
            COALESCE((SELECT SUM(b.amount + b.discount_amount) FROM bill_payment_applications b WHERE b.bill_id = t2.id AND b.tenant_id = t2.tenant_id), 0) AS paid,
            COALESCE((SELECT SUM(v.amount) FROM vendor_credit_applications v WHERE v.bill_id = t2.id AND v.tenant_id = t2.tenant_id), 0) AS credits
          FROM transactions t2
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'bill' AND t2.status = 'posted') s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  await tx.execute(sql`
    UPDATE transactions t SET balance_due = t.total - s.used,
      bill_status = CASE WHEN t.total - s.used <= 0 THEN 'paid' WHEN s.used > 0 THEN 'partial' ELSE 'unpaid' END, updated_at = now()
    FROM (SELECT t2.id, COALESCE((SELECT SUM(v.amount) FROM vendor_credit_applications v WHERE v.credit_id = t2.id AND v.tenant_id = t2.tenant_id), 0) AS used
          FROM transactions t2
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type = 'vendor_credit' AND t2.status = 'posted') s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  // A payment's total is its cash: what it debited (A/R side) or credited (A/P side), less the discounts its links took.
  await tx.execute(sql`
    UPDATE transactions t SET total = s.cash, updated_at = now()
    FROM (SELECT t2.id,
            COALESCE((SELECT SUM(CASE WHEN t2.txn_type = 'customer_payment' THEN jl.debit ELSE jl.credit END) FROM journal_lines jl
                      WHERE jl.transaction_id = t2.id AND jl.tenant_id = t2.tenant_id), 0)
            - CASE WHEN t2.txn_type = 'customer_payment'
                THEN COALESCE((SELECT SUM(p.discount_amount) FROM payment_applications p WHERE p.payment_id = t2.id AND p.tenant_id = t2.tenant_id), 0)
                ELSE COALESCE((SELECT SUM(b.discount_amount) FROM bill_payment_applications b WHERE b.payment_id = t2.id AND b.tenant_id = t2.tenant_id), 0)
              END AS cash
          FROM transactions t2
          WHERE t2.tenant_id = ${tenantId} AND t2.import_batch_id = ${batchId}::uuid AND t2.txn_type IN ('customer_payment', 'bill_payment')
            AND t2.status = 'posted') s
    WHERE t.id = s.id AND t.tenant_id = ${tenantId}`);
  ctx.progress('balances', 1, 1);

  // ── 4. Opening stock at the last date (slice A, Q-P351v) ─────────
  const valuation: Array<{ itemId: string; quantity: string; value: string; at: RowAt }> = [];
  const reconciledControls = new Map<string, { asOf: string; amount: Decimal; at: RowAt }>();
  let valuationRows = 0;
  for await (const { row: c, at } of stagedRows<ImportStagedControlRow>(tx, input.sessionId, 'controls')) {
    bump('controls');
    if (c.kind === 'reconciled') {
      // U-277: the latest reconciled balance per account (checked against the reconciled lines below).
      at.sourceId = c.key;
      const prev = reconciledControls.get(c.key);
      if (!prev || c.asOf >= prev.asOf) reconciledControls.set(c.key, { asOf: c.asOf, amount: D(c.amount), at: { ...at } });
      continue;
    }
    if (c.kind !== 'inventory_valuation' || !input.lastDate || c.asOf !== input.lastDate) continue;
    at.sourceId = c.key;
    valuationRows++;
    const item = itemRefs.get(c.key);
    if (!item || !item.id || item.itemType !== 'inventory_part') {
      throw rowError(422, 'IMPORT_ITEM_NOT_INVENTORY', 'A valuation row names an item that is not an inventory part of the package.', at, { field: 'key' });
    }
    try { assertWholeCentAmount(c.amount, 'amount'); } catch (e) { atRow(e, at); }
    const quantity = D(c.quantity).toFixed();
    const value = D(c.amount).toFixed(2);
    if (D(quantity).isZero() && D(value).isZero()) continue;
    // U-311: every row posts exactly as given (value at quantity 0, opposite signs): the walk takes it with no
    // correction and no residual, and the freeze date keeps it the fixed starting point of every later walk.
    valuation.push({ itemId: item.id, quantity, value, at });
  }
  if (sawInventory && valuationRows === 0) {
    throw AppError.unprocessableEntity('The history posts to inventory but the package has no inventory valuation at its last date.',
      'IMPORT_VALUATION_REQUIRED', { lastDate: input.lastDate });
  }
  let stockValue = D(0);
  if (valuation.length > 0) {
    const offset = historyInventory ?? await historyAccount(ctx, 'inventory');
    const { postAdjustment } = await import('../inventory-adjustment.service.js');
    const stocked: string[] = [];
    for (let i = 0; i < valuation.length; i += LINK_INSERT) {
      const chunk = valuation.slice(i, i + LINK_INSERT);
      let txnId: string;
      try {
        txnId = (await postAdjustment(tenantId, companyId, {
          txnDate: input.lastDate!, adjustmentAccountId: offset,
          memo: `Opening inventory from the imported books (valuation as of ${input.lastDate})`,
          lines: chunk.map((v) => ({ itemId: v.itemId, ...(D(v.quantity).isZero() ? {} : { quantityChange: v.quantity }), valueChange: v.value })),
        }, userId, tx, { openingZero: true, asGiven: true })).id;
      } catch (e) { atRow(e, chunk[0]!.at); }
      const mv = await tx.select({ itemId: inventoryMovements.itemId, quantity: inventoryMovements.quantity, value: inventoryMovements.value })
        .from(inventoryMovements).where(and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.transactionId, txnId)));
      const byItem = new Map(mv.map((m) => [m.itemId, m]));
      for (const v of chunk) {
        const m = byItem.get(v.itemId);
        if (!m || !D(m.quantity).equals(v.quantity) || !D(m.value).equals(v.value)) {
          throw rowError(422, 'IMPORT_VALUATION_MISMATCH', 'The opening stock did not post at the valuation\'s quantity and value.', v.at);
        }
        stockValue = stockValue.plus(v.value);
      }
      stocked.push(txnId);
    }
    toStamp.push(...stocked);
    await stamp();
  }
  // ── 5. Opening reconciliations (U-277, imports-cleared-v1) ───────
  // Per bank or credit card account with reconciled lines: ONE completed reconciliation dated the latest reconciled
  // line, beginning 0, ending = the sum of those lines (debit − credit: the GL orientation the reconciliation service
  // keeps), with those lines cleared. The next reconciliation begins from it, and the register shows them reconciled.
  // The account's `reconciled` control must equal the sum (422 IMPORT_RECONCILED_MISMATCH, nothing posts).
  const recon = { accounts: 0, lines: 0, otherAccountLines: 0 };
  {
    const byAccount = new Map<string, typeof reconciledLines>();
    for (const x of reconciledLines) {
      const list = byAccount.get(x.accountId);
      if (list) list.push(x); else byAccount.set(x.accountId, [x]);
    }
    const controlsByAccount = new Map<string, { amount: Decimal; at: RowAt }>();
    for (const [sourceId, ctl] of reconciledControls) {
      const accountId = acct.get(sourceId);
      if (!accountId) throw rowError(422, 'IMPORT_REF_MISSING', 'A reconciled control names an account the package does not have.', ctl.at, { field: 'key' });
      const e = controlsByAccount.get(accountId);
      controlsByAccount.set(accountId, { amount: (e?.amount ?? D(0)).plus(ctl.amount), at: e?.at ?? ctl.at });
    }
    const ids = [...new Set([...byAccount.keys(), ...controlsByAccount.keys()])].sort();
    const kinds = ids.length === 0 ? [] : await tx.select({ id: accounts.id, type: accounts.accountType, detail: accounts.detailType }).from(accounts)
      .where(and(eq(accounts.tenantId, tenantId), inArray(accounts.id, ids)));
    const reconcilable = new Set(kinds.filter((a) => (a.type === 'asset' && BANK_DETAIL_TYPES.includes(a.detail ?? ''))
      || (a.type === 'liability' && a.detail === 'credit_card')).map((a) => a.id));
    const mismatch = 'The reconciled lines of this account do not add up to its reconciled balance in the source.';
    for (const accountId of ids) {
      const lines = byAccount.get(accountId) ?? [];
      if (!reconcilable.has(accountId)) {
        // Reconciled lines on another kind of account (not a bank or credit card) arrive uncleared and are counted.
        recon.otherAccountLines += lines.length;
        continue;
      }
      const sum = lines.reduce((s, x) => s.plus(x.amount), D(0));
      const ctl = controlsByAccount.get(accountId);
      if (ctl ? !ctl.amount.equals(sum) : lines.length > 0) {
        if (ctl) throw rowError(422, 'IMPORT_RECONCILED_MISMATCH', mismatch, ctl.at, { field: 'amount' });
        const sourceId = [...acct].find(([, v]) => v === accountId)?.[0];
        throw new AppError(422, `${mismatch} The package has no reconciled control for it.`, 'IMPORT_RECONCILED_MISMATCH',
          { part: 'controls', field: 'key', ...(sourceId ? { sourceId } : {}) });
      }
      if (lines.length === 0) continue;
      const statementDate = lines.reduce((m, x) => (x.date > m ? x.date : m), lines[0]!.date);
      const lineIds: string[] = [];
      for (let i = 0; i < lines.length; i += LINK_INSERT) {
        const part = lines.slice(i, i + LINK_INSERT);
        const r = await tx.execute(sql`SELECT jl.id::text AS id FROM journal_lines jl
          JOIN unnest(${pgArray(part.map((x) => x.transactionId))}::uuid[], ${pgArray(part.map((x) => String(x.lineOrder)))}::int[]) AS v(t, o)
            ON jl.transaction_id = v.t AND jl.line_order = v.o
          WHERE jl.tenant_id = ${tenantId} AND jl.account_id = ${accountId}::uuid AND jl.is_void_reversal = false`);
        if (r.rows.length !== part.length) throw AppError.internal('Import: a reconciled line was not found after posting.');
        lineIds.push(...(r.rows as Array<{ id: string }>).map((x) => x.id));
      }
      const now = new Date();
      const [rec] = await tx.insert(reconciliations).values({
        tenantId, companyId, accountId, statementDate, statementEndingBalance: sum.toFixed(4), beginningBalance: '0',
        clearedBalance: sum.toFixed(4), difference: '0', status: 'complete', completedAt: now, completedBy: userId ?? null,
      }).returning({ id: reconciliations.id });
      for (let i = 0; i < lineIds.length; i += LINK_INSERT) {
        await tx.insert(reconciliationLines).values(lineIds.slice(i, i + LINK_INSERT)
          .map((journalLineId) => ({ reconciliationId: rec!.id, journalLineId, isCleared: true, clearedAt: now })));
      }
      await auditLog(tenantId, 'create', 'reconciliation', rec!.id, null,
        { accountId, statementDate, status: 'complete', source: HISTORICAL_SOURCE, batchId, clearedLines: lineIds.length }, userId, tx);
      recon.accounts++;
      recon.lines += lineIds.length;
    }
  }

  // U-311 (imports-inventory-freeze-v1): stock history up to the last date is fixed from now on: postings, edits, voids
  // and deletes that move stock on or before it are 409 INVENTORY_FROZEN_BEFORE, and every costing walk starts after it
  // from the opening stock above. Set after the opening stock posted (it is dated the last date); rolled back with a
  // failed commit. Company data, so restoring the company from its pre-import backup clears it.
  const frozenThrough = input.lastDate;
  if (frozenThrough) {
    await tx.update(companies).set({ inventoryFrozenThrough: frozenThrough, updatedAt: new Date() })
      .where(and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)));
  }

  // Records the source keeps inactive go inactive now that everything that names them has posted.
  const off = async (table: typeof accounts | typeof contacts | typeof items | typeof tags | typeof salesTaxItems | typeof salesTaxCodes, ids: string[]) => {
    if (ids.length > 0) await tx.update(table).set({ isActive: false }).where(and(eq(table.tenantId, tenantId), inArray(table.id, ids)));
  };
  await off(accounts, inactive.accounts);
  await off(contacts, inactive.contacts);
  await off(items, inactive.items);
  await off(tags, inactive.tags);
  await off(salesTaxItems, inactive.taxItems);
  await off(salesTaxCodes, inactive.taxCodes);
  bump('inactive', Object.values(inactive).reduce((s, l) => s + l.length, 0));

  // ── External ids, audit ─────────────────────────────────────────
  const recorded: RecordResult = await recordExternalIds(tx, {
    tenantId, companyId, sourceSystem: input.sourceSystem, sourceScope: input.sourceScope,
  }, batchId, externalIds);
  const summary = {
    transactions: n, typed: counts['typed'] ?? 0, journalEntries: counts['journalEntries'] ?? 0, voided: counts['voided'] ?? 0,
    lists: Object.fromEntries(Object.entries(counts).filter(([k]) => /^(accounts|contacts|items|tags|tax|jobs|names|paymentMethods)/.test(k))),
    links: { ar: counts['arLinks'] ?? 0, ap: counts['apLinks'] ?? 0, vendorCredit: counts['vendor_creditLinks'] ?? 0, deposit: counts['depositLinks'] ?? 0, zero: counts['linksZero'] ?? 0 },
    openingStock: { items: valuation.length, value: stockValue.toFixed(2), date: valuation.length > 0 ? input.lastDate : null },
    inventoryFrozenThrough: frozenThrough,
    reconciled: { ...recon, clearedNotReconciled: counts['clearedNotReconciled'] ?? 0 },
    externalIds: recorded,
  };
  await auditLog(tenantId, 'create', 'import_historical', batchId, null, { ...summary, companyId }, userId, tx);
  return { created: n, skipped: 0, historical: summary } as unknown as ImportCommitResult;
}
