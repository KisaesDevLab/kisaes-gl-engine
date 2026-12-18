// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Fill payees from the bank text (feed-fields-v1): waiting lines with no
 * payee (no suggested and no staged contact) get one from
 *   1. trusted categorization history for the line's text (the history key
 *      of the import pipeline: confirmed 3+ times, under 20% overridden), or
 *   2. the line's cleaned name matching exactly one active contact
 *      (case-insensitive); two or more contacts with that name are skipped.
 * A pending line gets the suggested contact, an assigned line the staged
 * one (what accept reads first). Nothing else changes: no contact is
 * created, no account, tag, memo, date or amount is touched. Generic: not
 * tied to any client; MyBooks' check-image backfill is a separate route.
 */

import { and, asc, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { bankFeedItems, contacts } from '../db/schema/index.js';
import { historyKeysFor, isTrustedHistory } from './ai-categorization.service.js';
import { historyByPattern } from './bank-import/post-process.js';

/** Lines read per page. */
export const FEED_LINES_PAGE = 500;
/** allPending stops after this many lines; the response says so (truncated). */
export const FEED_LINES_MAX = 10_000;

/** Which waiting lines a feed-fields-v1 bulk command looks at. */
export interface FeedLineSelector {
  feedItemIds?: string[];
  allPending?: boolean;
  bankConnectionId?: string;
}

export interface PayeeProposal {
  id: string;
  contactId: string;
  contactName: string;
  /** history: trusted categorization history; name: the cleaned name equals one contact's name. */
  source: 'history' | 'name';
}

export interface FillPayeesResult {
  proposals: PayeeProposal[];
  /** Lines written (0 on a dry run). */
  filled: number;
  /** Waiting lines with no payee that were looked at. */
  scanned: number;
  /** allPending stopped at FEED_LINES_MAX lines. */
  truncated: boolean;
}

type Line = Pick<typeof bankFeedItems.$inferSelect,
  'id' | 'status' | 'description' | 'originalDescription'>;

/** Waiting lines with no payee in scope, in id order after `afterId`. */
export function waitingWithoutPayeeWhere(tenantId: string, companyId: string | null | undefined, sel: FeedLineSelector, afterId?: string): SQL {
  return and(
    eq(bankFeedItems.tenantId, tenantId),
    inArray(bankFeedItems.status, ['pending', 'assigned']),
    isNull(bankFeedItems.matchedTransactionId),
    isNull(bankFeedItems.suggestedContactId),
    isNull(bankFeedItems.assignedContactId),
    companyId ? or(eq(bankFeedItems.companyId, companyId), isNull(bankFeedItems.companyId)) : undefined,
    sel.feedItemIds ? inArray(bankFeedItems.id, [...new Set(sel.feedItemIds)]) : undefined,
    sel.bankConnectionId ? eq(bankFeedItems.bankConnectionId, sel.bankConnectionId) : undefined,
    afterId ? gt(bankFeedItems.id, afterId) : undefined,
  )!;
}

/** Active contacts the company can use, by lower-cased display name. */
async function contactsByName(tenantId: string, companyId: string | null | undefined, names: string[]) {
  const out = new Map<string, Array<{ id: string; displayName: string }>>();
  if (names.length === 0) return out;
  const rows = await db.select({ id: contacts.id, displayName: contacts.displayName }).from(contacts)
    .where(and(
      eq(contacts.tenantId, tenantId),
      eq(contacts.isActive, true),
      companyId ? or(eq(contacts.companyId, companyId), isNull(contacts.companyId)) : undefined,
      sql`lower(${contacts.displayName}) IN (SELECT jsonb_array_elements_text(${JSON.stringify(names)}::jsonb))`,
    ));
  for (const r of rows) {
    const k = r.displayName.toLowerCase();
    out.set(k, [...(out.get(k) ?? []), r]);
  }
  return out;
}

/** Active contacts by id (the company's or shared). */
async function activeContacts(tenantId: string, companyId: string | null | undefined, ids: string[]) {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const rows = await db.select({ id: contacts.id, displayName: contacts.displayName }).from(contacts)
    .where(and(
      eq(contacts.tenantId, tenantId),
      inArray(contacts.id, ids),
      eq(contacts.isActive, true),
      companyId ? or(eq(contacts.companyId, companyId), isNull(contacts.companyId)) : undefined,
    ));
  for (const r of rows) out.set(r.id, r.displayName);
  return out;
}

/** The proposals for one page of lines. */
async function proposeFor(tenantId: string, companyId: string | null | undefined, lines: Line[]): Promise<PayeeProposal[]> {
  const keys = lines.map((l) => historyKeysFor(l));
  const wanted = [...new Set(keys.flatMap((k) => (k.readable ? [k.currentKey, k.legacyKey].filter(Boolean) : [])))];
  const history = await historyByPattern(tenantId, wanted);

  // 1. Trusted history with a contact (current key, else the legacy key, as the import pipeline reads it).
  const fromHistory = new Map<string, string>();
  lines.forEach((l, n) => {
    const k = keys[n]!;
    if (!k.readable) return;
    const row = (k.currentKey ? history.get(k.currentKey)?.[0] : undefined)
      ?? (k.legacyKey && k.legacyKey !== k.currentKey ? history.get(k.legacyKey)?.[0] : undefined);
    if (row && row.contactId && isTrustedHistory(row)) fromHistory.set(l.id, row.contactId);
  });
  const historyContacts = await activeContacts(tenantId, companyId, [...new Set(fromHistory.values())]);

  // 2. The cleaned name equals exactly one active contact's name.
  const nameOf = (l: Line) => (l.description ?? '').trim().toLowerCase();
  const byName = await contactsByName(tenantId, companyId,
    [...new Set(lines.filter((l) => !historyContacts.has(fromHistory.get(l.id) ?? '')).map(nameOf).filter((n) => n.length >= 2))]);

  const out: PayeeProposal[] = [];
  for (const l of lines) {
    const hid = fromHistory.get(l.id);
    const hname = hid ? historyContacts.get(hid) : undefined;
    if (hid && hname) { out.push({ id: l.id, contactId: hid, contactName: hname, source: 'history' }); continue; }
    const named = byName.get(nameOf(l));
    if (named && named.length === 1) out.push({ id: l.id, contactId: named[0]!.id, contactName: named[0]!.displayName, source: 'name' });
  }
  return out;
}

/** POST /banking/feed/fill-payees. */
export async function fillPayees(
  tenantId: string,
  companyId: string | null | undefined,
  sel: FeedLineSelector,
  opts: { dryRun?: boolean } = {},
): Promise<FillPayeesResult> {
  const result: FillPayeesResult = { proposals: [], filled: 0, scanned: 0, truncated: false };
  let afterId: string | undefined;
  for (;;) {
    const page: Line[] = await db.select({
      id: bankFeedItems.id, status: bankFeedItems.status,
      description: bankFeedItems.description, originalDescription: bankFeedItems.originalDescription,
    }).from(bankFeedItems)
      .where(waitingWithoutPayeeWhere(tenantId, companyId, sel, afterId))
      .orderBy(asc(bankFeedItems.id))
      .limit(FEED_LINES_PAGE);
    if (page.length === 0) break;
    result.scanned += page.length;
    const proposals = await proposeFor(tenantId, companyId, page);
    result.proposals.push(...proposals);
    if (!opts.dryRun) {
      const statusById = new Map(page.map((l) => [l.id, l.status]));
      for (const p of proposals) {
        const assigned = statusById.get(p.id) === 'assigned';
        // Written only while the line still waits with no payee.
        const done = await db.update(bankFeedItems)
          .set({ ...(assigned ? { assignedContactId: p.contactId } : { suggestedContactId: p.contactId }), updatedAt: new Date() })
          .where(and(
            eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.id, p.id),
            eq(bankFeedItems.status, assigned ? 'assigned' : 'pending'),
            isNull(bankFeedItems.suggestedContactId), isNull(bankFeedItems.assignedContactId),
          ))
          .returning({ id: bankFeedItems.id });
        result.filled += done.length;
      }
    }
    // Lines left without a payee stay in the set, so page by id.
    afterId = page[page.length - 1]!.id;
    if (page.length < FEED_LINES_PAGE || sel.feedItemIds) break;
    if (result.scanned >= FEED_LINES_MAX) { result.truncated = true; break; }
  }
  return result;
}
