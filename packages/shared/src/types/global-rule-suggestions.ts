// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { GlobalRuleSuggestionSettings } from '../schemas/global-rule-suggestions.js';

/** One client's evidence for a suggestion. */
export interface GlobalRuleSuggestionClient {
  tenantId: string;
  tenantName: string;
  /** This client's account the payee is coded to (pre-selected in the match step). */
  accountId: string;
  accountName: string;
  accountNumber: string | null;
  /** How the account joined the group: shared tag, name similarity, or it is the reference account. */
  matchedBy: 'tag' | 'name' | 'reference';
  /** Name similarity to the group's reference name, 0–100 (matchedBy 'name'). */
  namePercent: number | null;
  /** Posted lines (in the window) the proposed condition fires on. */
  matchingLines: number;
  /** Of those, lines coded to accountId. */
  agreeingLines: number;
  /** agreeingLines / matchingLines, 0–100. */
  agreementPct: number;
  /** Posted lines whose payee text gave this key (the condition is tested on each). */
  candidateLines: number;
  /** The client has its own active rule for this payee and account. */
  hasRule: boolean;
}

export interface GlobalRuleSuggestion {
  /** Stable id: the key text and account key. */
  id: string;
  /** Normalized payee text; the proposed condition is descriptor contains keyText. */
  keyText: string;
  condition: { type: 'leaf'; field: 'descriptor'; operator: 'contains'; value: string };
  /** Identity of "the same account" across clients; send it back to dismiss. */
  accountKey: string;
  accountType: string;
  tag: { kind: 'system' | 'standard'; key: string } | null;
  referenceName: string;
  clientCount: number;
  lineCount: number;
  /**
   * Analysed clients where the proposed condition fires on posted lines but
   * which code them differently (another account, or no clear majority). A
   * Global rule would fire there too, so these need a look before creating it.
   */
  otherClients: number;
  /** Posted lines at those clients the condition fires on. */
  otherLines: number;
  clients: GlobalRuleSuggestionClient[];
}

export interface GlobalRuleSuggestionsResponse {
  settings: GlobalRuleSuggestionSettings;
  /** Settings saved for this firm (false: the defaults are in use). */
  settingsSaved: boolean;
  /** The caller may change settings and dismiss (firm admin). */
  canEdit: boolean;
  /** Clients analysed: the firm's active clients the caller works, with banking read and Global rules on. */
  clientsAnalysed: number;
  /** A client had more posted lines in the window than are read; the oldest were left out. */
  truncated: boolean;
  dismissedCount: number;
  suggestions: GlobalRuleSuggestion[];
  total: number;
  limit: number;
  offset: number;
}
