// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Helpers of the Trial Balance and payroll import tools.

import { and, eq, inArray, isNull, or, type AnyColumn } from 'drizzle-orm';
import DecimalLib from 'decimal.js';
import { z } from 'zod';
import { db } from '../db/index.js';
import { accounts, companies, tags, users } from '../db/schema/index.js';
import { McpToolError, type ToolContext } from './registry.js';

const Decimal = DecimalLib.default || DecimalLib;

/** An amount as a decimal string with at least the cents. */
export function amount(v: string | number | null | undefined): string {
  const d = new Decimal(v ?? 0);
  return d.toFixed(Math.max(2, Math.min(4, d.decimalPlaces())));
}

/** Adds decimal strings exactly. */
export const total = (values: ReadonlyArray<string | number | null | undefined>): string =>
  amount(values.reduce<InstanceType<typeof Decimal>>((s, v) => s.plus(v ?? 0), new Decimal(0)).toString());

/** How many rows to skip, for the next page of a list. */
export const offsetArg = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)), z.number().int().min(0).max(1_000_000).optional(),
).describe('Rows to skip, for the next page (default 0)');

/** The company's own rows and the ones the whole client file shares. */
export const ownOrShared = (column: AnyColumn, ctx: ToolContext) => or(isNull(column), eq(column, ctx.companyId));

export interface AccountName { id: string; number: string | null; name: string; type: string; active: boolean }

/** Accounts this company can use, by id; ids of other companies or clients are simply absent. */
export async function accountsById(ctx: ToolContext, ids?: ReadonlyArray<string>): Promise<Map<string, AccountName>> {
  if (ids && ids.length === 0) return new Map();
  const rows = await db.select({
    id: accounts.id, number: accounts.accountNumber, name: accounts.name, type: accounts.accountType, isActive: accounts.isActive,
  }).from(accounts).where(and(
    eq(accounts.tenantId, ctx.tenantId), ownOrShared(accounts.companyId, ctx),
    ...(ids ? [inArray(accounts.id, [...new Set(ids)])] : []),
  ));
  return new Map(rows.map((r) => [r.id, { id: r.id, number: r.number, name: r.name, type: r.type, active: r.isActive !== false }]));
}

/** As accountsById, but refuses when any id is not an account of this company. */
export async function requireAccounts(ctx: ToolContext, ids: ReadonlyArray<string>): Promise<Map<string, AccountName>> {
  const found = await accountsById(ctx, ids);
  const missing = [...new Set(ids)].filter((i) => !found.has(i));
  if (missing.length > 0) {
    throw new McpToolError('ACCOUNT_NOT_FOUND', `Not an account of ${ctx.companyName}: ${missing.slice(0, 5).join(', ')}. Nothing was changed.`);
  }
  return found;
}

export async function requireTags(ctx: ToolContext, ids: readonly string[]): Promise<void> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const found = await db.select({ id: tags.id }).from(tags)
    .where(and(eq(tags.tenantId, ctx.tenantId), ownOrShared(tags.companyId, ctx), inArray(tags.id, wanted)));
  if (found.length !== wanted.length) throw new McpToolError('TAG_NOT_FOUND', `A tag is not a tag of ${ctx.companyName}. Nothing was changed.`);
}

/** Display names of the people who made notes, sign-offs and so on. */
export async function userNames(ids: ReadonlyArray<string | null | undefined>): Promise<(id: string | null | undefined) => string | null> {
  const wanted = [...new Set(ids.filter((i): i is string => !!i))];
  const rows = wanted.length > 0
    ? await db.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, wanted))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r.name]));
  return (i) => (i ? byId.get(i) ?? null : null);
}

/**
 * Refuses a change dated on or before the company's closing date. Owner
 * decision 2026-12-23: over MCP a closed month is always refused and the
 * person is sent to the app. The ledger refuses too, except for adjusting
 * entries of a company without a closing-date password, which the app lets
 * the firm post; this check covers those.
 */
export async function assertOpenPeriod(ctx: ToolContext, dates: ReadonlyArray<string>): Promise<void> {
  const [row] = await db.select({ lockDate: companies.lockDate }).from(companies)
    .where(and(eq(companies.tenantId, ctx.tenantId), eq(companies.id, ctx.companyId))).limit(1);
  const lockDate = row?.lockDate;
  const closed = lockDate ? dates.find((d) => d <= lockDate) : undefined;
  if (closed) {
    throw new McpToolError(
      'TB_PERIOD_LOCKED',
      `${closed} is in a closed period (closing date ${lockDate}), so this cannot be done through MCP. Nothing was changed. Do it in the app.`,
    );
  }
}
