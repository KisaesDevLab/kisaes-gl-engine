// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * AI name clean-up on request (feed-fields-v1): POST /banking/feed/clean-names.
 *
 * The only feed path that calls AI for names when the owner asks; imports
 * and re-cleans never do here. Names only: the reply's account, tag, memo and
 * confidence are thrown away (previewCategorize persists nothing), and the
 * only column written is a waiting line's `description`. The bank's text
 * stays in `original_description`; a plain re-clean (bulk-recleanse) puts the
 * built-in name back. No contact is created and no payee, account or amount
 * changes. AI off (disabled, no provider, the function turned off, or no
 * consent for the company) is 409 AI_OFF before anything is sent; a
 * provider that fails for every line is 502 AI_UNAVAILABLE, nothing written.
 */

import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { bankFeedItems, contacts } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { applyCleanseContactName } from './bank-feed.service.js';
import type { FeedLineSelector } from './bank-feed-fill-payees.service.js';

/** Lines per request: each line is one AI call. allPending goes on with afterId = nextAfterId. */
export const CLEAN_NAMES_MAX = 500;

/** Codes that mean AI is deliberately off (not an outage). */
const AI_OFF_CODES = new Set(['ai_disabled_globally', 'ai_no_provider_configured', 'ai_function_disabled', 'ai_consent_blocked']);

export interface CleanNamesResult {
  /** Lines whose name changed. */
  cleaned: Array<{ id: string; description: string }>;
  /** Lines the AI gave no better name for (kept as they were). */
  unchanged: string[];
  /** Lines whose AI call failed (code AI_FAILED), kept as they were. */
  failures: Array<{ id: string; code: string; error: string }>;
  /** allPending: the last line of this batch when more wait after it, else null. */
  nextAfterId: string | null;
}

function aiOff(code: string): AppError {
  return AppError.conflict('AI is turned off, so names can\'t be cleaned up with AI. Turn on AI in settings first.', 'AI_OFF', { reason: code });
}

/** POST /banking/feed/clean-names. */
export async function cleanNamesWithAi(
  tenantId: string,
  companyId: string | null | undefined,
  sel: FeedLineSelector & { afterId?: string },
): Promise<CleanNamesResult> {
  const ai = await import('./ai-categorization.service.js');
  const { getConfig } = await import('./ai-config.service.js');
  try {
    ai.assertCategorizationEnabled(await getConfig());
  } catch (err) {
    if (err instanceof AppError && err.code && AI_OFF_CODES.has(err.code)) throw aiOff(err.code);
    throw err;
  }

  const where = and(
    eq(bankFeedItems.tenantId, tenantId),
    inArray(bankFeedItems.status, ['pending', 'assigned']),
    isNull(bankFeedItems.matchedTransactionId),
    companyId ? or(eq(bankFeedItems.companyId, companyId), isNull(bankFeedItems.companyId)) : undefined,
    sel.feedItemIds ? inArray(bankFeedItems.id, [...new Set(sel.feedItemIds)]) : undefined,
    sel.bankConnectionId ? eq(bankFeedItems.bankConnectionId, sel.bankConnectionId) : undefined,
    sel.afterId ? gt(bankFeedItems.id, sel.afterId) : undefined,
  );
  const lines = await db.select({
    id: bankFeedItems.id, status: bankFeedItems.status, amount: bankFeedItems.amount,
    description: bankFeedItems.description, originalDescription: bankFeedItems.originalDescription,
  }).from(bankFeedItems).where(where).orderBy(asc(bankFeedItems.id)).limit(CLEAN_NAMES_MAX + 1);
  const more = lines.length > CLEAN_NAMES_MAX;
  const batch = lines.slice(0, CLEAN_NAMES_MAX).filter((l) => (l.originalDescription || l.description || '').trim().length > 0);
  const result: CleanNamesResult = {
    cleaned: [], unchanged: [], failures: [],
    nextAfterId: more && sel.allPending ? lines[CLEAN_NAMES_MAX - 1]!.id : null,
  };
  if (batch.length === 0) return result;

  let rows: Awaited<ReturnType<typeof ai.previewCategorize>>;
  try {
    rows = await ai.previewCategorize(tenantId,
      batch.map((l) => ({ description: l.originalDescription || l.description || '', amount: l.amount })), companyId ?? null);
  } catch (err) {
    if (err instanceof AppError && err.code && AI_OFF_CODES.has(err.code)) throw aiOff(err.code);
    throw err;
  }

  // A name equal to an existing contact's is that contact's spelling, as is.
  const names = [...new Set(rows.map((r) => (r.cleanedName ?? '').trim().toLowerCase()).filter(Boolean))];
  const known = new Map<string, string>();
  if (names.length > 0) {
    const cs = await db.select({ displayName: contacts.displayName }).from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.isActive, true),
        sql`lower(${contacts.displayName}) IN (SELECT jsonb_array_elements_text(${JSON.stringify(names)}::jsonb))`));
    for (const c of cs) known.set(c.displayName.toLowerCase(), c.displayName);
  }

  for (const r of rows) {
    const line = batch[r.index];
    if (!line) continue;
    if (r.error) {
      // The provider's text may echo the line; the code only.
      result.failures.push({ id: line.id, code: 'AI_FAILED', error: 'AI could not clean up this name.' });
      continue;
    }
    const raw = (r.cleanedName ?? '').trim();
    const name = raw ? (known.get(raw.toLowerCase()) ?? applyCleanseContactName(raw, null)) : null;
    if (!name || name === line.description) { result.unchanged.push(line.id); continue; }
    const done = await db.update(bankFeedItems).set({ description: name, updatedAt: new Date() })
      .where(and(eq(bankFeedItems.tenantId, tenantId), eq(bankFeedItems.id, line.id),
        inArray(bankFeedItems.status, ['pending', 'assigned']), isNull(bankFeedItems.matchedTransactionId)))
      .returning({ id: bankFeedItems.id });
    if (done.length > 0) result.cleaned.push({ id: line.id, description: name });
    else result.unchanged.push(line.id);
  }

  if (result.cleaned.length === 0 && result.unchanged.length === 0 && result.failures.length > 0) {
    throw new AppError(502, 'The AI service could not be reached, so no names were changed. Try again later.', 'AI_UNAVAILABLE');
  }
  return result;
}
