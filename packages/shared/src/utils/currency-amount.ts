// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Whole-cent postings (U-303, capability whole-cent-postings-v1).
 *
 * A currency amount that posts to the ledger, or is stored as a document
 * amount that will post, has at most CURRENCY_DECIMALS significant decimal
 * places. Money columns stay decimal(19,4) and trailing zeros are fine
 * ("10.5000" is 10.50); a non-zero third or fourth decimal ("10.005") is
 * refused with 400 AMOUNT_SUBCENT, never rounded. The engine checks it twice:
 * on the request field (currencyAmountIssue, through the zod schemas) and on
 * every journal line a posting writes (ledger.service assertWholeCents).
 *
 * Fields that legitimately carry more precision keep their 4 (or 6) places;
 * they are listed in EXTRA_PRECISION_FIELDS with the reason.
 */

import { z } from 'zod';

/** Decimal places of the company currency (USD). One constant; the engine has no per-currency notion. */
export const CURRENCY_DECIMALS = 2;

/** Error code of a refused sub-cent amount, on the request field and at the posting choke point. */
export const AMOUNT_SUBCENT = 'AMOUNT_SUBCENT';

export const AMOUNT_SUBCENT_MESSAGE = 'Amounts are in whole cents: use at most 2 decimal places.';

const PLAIN_DECIMAL = /^\s*[+-]?\d*(?:\.(\d*))?\s*$/;

/**
 * True when `value` is a plain decimal string (or a number) with a non-zero
 * digit past the second decimal place: "10.005" and "0.0001" are sub-cent;
 * "10", "10.5", "10.50" and "10.5000" are not. Anything that is not a plain
 * decimal (empty, "abc", an exponent) is not judged here: the field's own
 * rule, or the posting's decimal parse, refuses it.
 */
export function hasSubCent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return false;
    value = String(value);
  }
  if (typeof value !== 'string') return false;
  const m = PLAIN_DECIMAL.exec(value);
  if (!m) return false;
  const frac = m[1] ?? '';
  return /[1-9]/.test(frac.slice(CURRENCY_DECIMALS));
}

let storedSubCentAllowance: (() => boolean) | null = null;

/**
 * The engine's hook for amounts that are already stored (api
 * services/stored-subcent.ts): while it answers true, the request-field
 * check lets a sub-cent amount through to the service, which judges it
 * against the stored row. Never set in the web; null means the strict rule.
 */
export function setStoredSubCentAllowance(fn: (() => boolean) | null): void {
  storedSubCentAllowance = fn;
}

/**
 * The refinement every posted-amount field carries on top of its existing
 * rule (sign, size, format are unchanged). The issue carries
 * params.code = AMOUNT_SUBCENT; the API's error handler answers it as
 * 400 AMOUNT_SUBCENT with the field path.
 */
export function currencyAmountIssue(value: unknown, ctx: z.RefinementCtx): void {
  if (hasSubCent(value)) {
    if (storedSubCentAllowance?.() === true) return;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: AMOUNT_SUBCENT_MESSAGE, params: { code: AMOUNT_SUBCENT } });
  }
}

/**
 * A posted currency amount: `base` (default a plain string) plus the
 * whole-cent rule. `currencyAmount(z.string().min(1))` keeps min(1).
 */
export function currencyAmount<T extends z.ZodTypeAny = z.ZodString>(base?: T) {
  return (base ?? z.string()).superRefine(currencyAmountIssue) as unknown as z.ZodEffects<T>;
}

/** A posted amount regex-checked as before (at most 4 places, sign/size unchanged), then whole cents. */
export function currencyAmountRe(re: RegExp, message?: string) {
  return z.string().regex(re, message).superRefine(currencyAmountIssue);
}

/**
 * Amount fields that keep more than 2 decimal places, and why. Matching
 * thresholds, rates and quantities are not postings; the posted figure they
 * feed is rounded to cents by the engine before it reaches a line.
 */
export const EXTRA_PRECISION_FIELDS: ReadonlyArray<{ field: string; places: number; reason: string }> = [
  { field: 'lines[].unitPrice, items.unitPrice/cost, price-levels unitPrice', places: 4, reason: 'a rate; the line amount is round2(quantity x unitPrice)' },
  { field: 'lines[].quantity, items quantities, baseQuantity', places: 4, reason: 'a count of units, not money' },
  { field: 'taxRate, discountPercent, defaultDiscountPercent, price-level percent, financeChargeAnnualRate, markup percents', places: 4, reason: 'a percentage or rate (tax rate stored to 6); the amount it produces is rounded to cents' },
  { field: 'items averageCost / inventory unit cost', places: 6, reason: 'average cost per unit; valuation and relief amounts are round2 (inventory-walk)' },
  { field: 'checks maxAmount (check-signature rules), bank-rule / conditional-rule amount and amount ranges', places: 4, reason: 'a matching threshold, compared against amounts, never posted' },
  { field: 'reconciliation statement balances (reconcileBalanceString)', places: 4, reason: 'a figure compared with the ledger; reconciliation service charges and interest are posted and are whole cents' },
  { field: 'tax-estimator inputs, report-builder decimals, budgets', places: 4, reason: 'planning and reporting figures that never post' },
];
