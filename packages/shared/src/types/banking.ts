// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { ReconSignoffSummary } from './reconciliation-signoff.js';

// 'assigned' — a category has been STAGED on the item (assigned_* columns)
// but NOT yet posted to the ledger. It stays actionable ("ready to approve")
// until approval flips it to 'categorized'. See migration 0119.
export type BankFeedStatus = 'pending' | 'assigned' | 'matched' | 'categorized' | 'excluded';
export type SyncStatus = 'active' | 'error' | 'disconnected';
export type ReconciliationStatus = 'in_progress' | 'complete';

export interface BankConnection {
  id: string;
  tenantId: string;
  accountId: string;
  provider: string;
  providerAccountId: string | null;
  providerItemId: string | null;
  institutionName: string | null;
  mask: string | null;
  lastSyncAt: string | null;
  syncStatus: SyncStatus;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  // The list endpoint joins the connection's account row and includes
  // its display name so the UI can label imports without a second fetch.
  accountName?: string | null;
}

export interface BankFeedItem {
  id: string;
  tenantId: string;
  bankConnectionId: string;
  providerTransactionId: string | null;
  feedDate: string;
  description: string | null;
  amount: string;
  category: string | null;
  status: BankFeedStatus;
  matchedTransactionId: string | null;
  suggestedAccountId: string | null;
  suggestedContactId: string | null;
  confidenceScore: string | null;
  createdAt: string;
  updatedAt: string;
  // Server-enriched display fields (joined from the bank connection and
  // suggestion tables). Present on list responses, absent on raw inserts.
  bankAccountName?: string | null;
  institutionName?: string | null;
  originalDescription?: string | null;
  suggestedAccountName?: string | null;
  // Resolved payee/vendor display name for the suggested contact (rule- or
  // AI-set). The feed's NAME column prefers this over the cleaned
  // descriptor. Joined on list responses; absent on raw inserts.
  suggestedContactName?: string | null;
  matchType?: 'rule' | 'ai' | 'manual' | string | null;
  // A split is staged on the row (splits_config has splits). Assign or
  // categorize without `splits` posts one line and drops it (U-164).
  // List responses only.
  hasStagedSplit?: boolean;
  // STATEMENT_CHECK_PAYEE_V1 — payee read off a check-image thumbnail and the
  // parsed check number; shown in the UI so they're visible/confirmable.
  payeeNameOnCheck?: string | null;
  checkNumber?: number | null;
  // Feed-item memo (migration 0118): Plaid seeds it with the bank's raw
  // payee text; user edits persist; categorize stamps it on the txn.
  memo?: string | null;
  // Two-phase workflow (migration 0119): the STAGED assignment on an
  // 'assigned' item — the human-chosen category awaiting approval. Distinct
  // from suggested* (AI guess) and lineTags (posted). assignedAccountName /
  // assignedTagName are joined display names on list responses.
  assignedAccountId?: string | null;
  assignedAccountName?: string | null;
  assignedContactId?: string | null;
  // Resolved payee/vendor display name for the human-assigned contact.
  assignedContactName?: string | null;
  assignedTagId?: string | null;
  assignedTagName?: string | null;
  assignedMemo?: string | null;
  // Rule-staged suggested tag (bank_feed_items.suggested_tag_id) and its
  // resolved name — surfaced on the feed so a rule-set tag is visible on a
  // PENDING item as a "suggested" pill before it's categorized.
  suggestedTagId?: string | null;
  suggestedTagName?: string | null;
  // For a CATEGORIZED/MATCHED item, the distinct tag names actually applied
  // on the matched transaction's journal lines (ADR 0XX §4.1). Null when
  // untagged / not yet posted; one element when uniform; two+ when mixed.
  lineTags?: string[] | null;
  // Count of already-posted ledger transactions that this PENDING item likely
  // corresponds to (same bank account, ±5 days, matching amount, not yet
  // matched to another feed item). Lets the feed surface a "Match" indicator so
  // in-system transactions (e.g. checks written in the ledger) aren't duplicated.
  // 0 for non-pending / already-matched rows.
  matchCandidateCount?: number;
  // feed-accept-v1 (Q-P26y): on a waiting row, the other side of a transfer
  // when exactly one exists (the transfer-candidates rule, default 3-day
  // window: another GL account, the exact opposite amount, waiting); else null.
  transferCandidate?: BankFeedTransferCandidate | null;
  // feed-accept-kind-v1 (U-178): what the row's live accept record did (the
  // record Undo acts on); null when the row has no entry or no live record.
  acceptKind?: 'post' | 'match' | 'transfer' | 'deposit' | 'payment' | null;
}

export interface BankFeedTransferCandidate {
  feedItemId: string;
  accountId: string;
  accountName: string;
}

export interface BankFeedFilters {
  // 'accepted' (feed-accept-v1): categorized and matched rows, entryVoided included.
  status?: BankFeedStatus | 'accepted';
  bankConnectionId?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  // When true, restrict the feed to actionable (pending) items by excluding
  // matched/categorized/excluded. A specific `status` filter takes precedence.
  actionableOnly?: boolean;
  // When true, restrict the feed to rows a RULE mapped (match_type = 'rule').
  // Filtered in the service WHERE so pagination/counts stay correct.
  ruleOnly?: boolean;
  // U-174 (feed-review-v1): the review bucket of waiting rows (the same
  // predicate as GET /banking/feed/counts); possible duplicates waiting for
  // a decision (true) or every row that isn't flagged (false).
  bucket?: 'ready' | 'review' | 'matches';
  possibleDuplicate?: boolean;
  // U-166 (feed-match-v2, Q-P26u): rows whose entry was voided (true) or
  // the others (false).
  entryVoided?: boolean;
  // U-199 (feed-entry-changed-v1): rows whose entry was changed since it was
  // accepted (true) or the others (false).
  entryChanged?: boolean;
  // U-177 (feed-transfer-window-v1): transfer window in days (1-10, default 3).
  transferWindowDays?: number;
  // Server-side column sort — the list paginates, so ordering must happen
  // in SQL, not on the loaded page.
  sortBy?: 'feedDate' | 'description' | 'category' | 'status' | 'amount' | 'checkNumber' | 'payee'
    | 'name' | 'originalDescription' | 'confidence';
  sortDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface CategorizeInput {
  accountId: string;
  // feed-fields-v1: null posts with no payee (a suggested one is not used).
  contactId?: string | null;
  memo?: string;
  // ADR 0XY §6 — tag stamped onto the categorized transaction's
  // user-side journal line. Typically sourced from a matching bank
  // rule's assign_tag_id or from explicit user selection in the
  // categorization drawer. Null means explicitly untagged.
  tagId?: string | null;
  // U-164 (feed-exact-v1): the owner's split lines; they must add up
  // exactly to the item's |amount|. Omitted = one line on accountId.
  splits?: FeedSplitLine[];
  // feed-fields-v1: the posted entry's date (YYYY-MM-DD) and check number
  // (digits; null = none). Omitted = the bank line's own.
  date?: string;
  checkNumber?: string | null;
}

export interface FeedSplitLine {
  accountId: string;
  // Positive decimal string with at most 2 decimals.
  amount: string;
  tagId?: string | null;
  memo?: string | null;
}

export interface Reconciliation {
  id: string;
  tenantId: string;
  accountId: string;
  statementDate: string;
  statementEndingBalance: string;
  beginningBalance: string;
  clearedBalance: string | null;
  difference: string | null;
  status: ReconciliationStatus;
  completedAt: string | null;
  completedBy: string | null;
  /** Begin charges (migration 0271, U-189): counted while *TxnId is null, posted by complete. */
  serviceChargeAmount?: string | null;
  serviceChargeDate?: string | null;
  serviceChargeAccountId?: string | null;
  serviceChargeTxnId?: string | null;
  interestAmount?: string | null;
  interestDate?: string | null;
  interestAccountId?: string | null;
  interestTxnId?: string | null;
  /** The worksheet also holds uncleared lines dated after the statement date (U-189). */
  includeLaterLines?: boolean;
  createdAt: string;
  updatedAt: string;
  /** Electronic sign-off state (history list only — GET /banking/reconciliations). */
  signoffs?: ReconSignoffSummary;
}

export interface ReconciliationLine {
  id: string;
  reconciliationId: string;
  journalLineId: string;
  isCleared: boolean;
  clearedAt: string | null;
}

export interface StartReconciliationInput {
  accountId: string;
  statementDate: string;
  statementEndingBalance: string;
}

export interface CsvColumnMapping {
  date: number;
  description: number;
  amount: number;
  debitColumn?: number;
  creditColumn?: number;
  // Optional check-number column; when absent the importer parses the
  // check number from the description ("CHECK 1234", ...).
  checkNumber?: number;
}
