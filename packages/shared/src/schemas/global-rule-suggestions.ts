// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Suggested Global rules (owner Q&A 2026-12-03/04): the firm's thresholds,
// the list query and a dismissal.

import { z } from 'zod';

export const GLOBAL_RULE_SUGGESTION_DEFAULTS = {
  minClients: 5,
  months: 12,
  minLines: 3,
  agreementPct: 80,
  nameMatchPct: 70,
  minAmount: '5.00',
} as const;

const wholeCents = /^\d{1,7}(\.\d{1,2})?$/;

export const globalRuleSuggestionSettingsSchema = z.object({
  /** Clients that must code the payee the same way. */
  minClients: z.number().int().min(2).max(50),
  /** Look-back window for posted bank lines. */
  months: z.number().int().min(1).max(36),
  /** Posted lines a client needs (a client with its own rule needs none). */
  minLines: z.number().int().min(1).max(50),
  /** Share of a client's matching lines coded to the one account. */
  agreementPct: z.number().int().min(50).max(100),
  /** Name similarity for two untagged accounts to count as the same account. */
  nameMatchPct: z.number().int().min(50).max(100),
  /** Lines smaller than this (either sign) are left out. */
  minAmount: z.string().regex(wholeCents, 'A dollar amount, up to 1,000,000.00').refine((v) => Number(v) <= 1_000_000, 'At most 1,000,000.00'),
});
export type GlobalRuleSuggestionSettings = z.infer<typeof globalRuleSuggestionSettingsSchema>;

export const globalRuleSuggestionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});
export type GlobalRuleSuggestionsQuery = z.infer<typeof globalRuleSuggestionsQuerySchema>;

export const globalRuleSuggestionDismissSchema = z.object({
  keyText: z.string().min(1).max(100),
  accountKey: z.string().min(1).max(200),
});
export type GlobalRuleSuggestionDismissInput = z.infer<typeof globalRuleSuggestionDismissSchema>;
