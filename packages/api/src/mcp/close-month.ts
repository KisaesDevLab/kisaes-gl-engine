// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The month argument of the close review and accrual tools, and the rule every
// Practice tool follows: work that was signed off stays as signed.

import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '../db/index.js';
import { resolvePeriodScope } from '../services/tb/period-scope.js';
import { isCalendarDate } from '../utils/calendar-date.js';
import { McpToolError, date, type McpClientContext } from './registry.js';

/** A real calendar day; Postgres would answer 2026-02-31 with an internal error. */
export const realDate = (value: string): boolean => isCalendarDate(value) && value >= '1990-01-01' && value <= '2199-12-31';

export const monthInput = (): z.ZodEffects<ReturnType<typeof date>, string, string> =>
  date('The month, given as its first day').refine((v) => realDate(v) && v.endsWith('-01'), 'Use the first day of a month, such as 2026-05-01');

/** First day of the month, and the first day of the next one (not included). */
export function monthRange(month: string): { start: string; end: string } {
  const [y, m] = month.split('-').map(Number);
  return { start: month, end: new Date(Date.UTC(y!, m!, 1)).toISOString().slice(0, 10) };
}

/**
 * Refuses work on months whose close has both sign-offs. The app lets a
 * person change them; over MCP the sign-off has to be undone in the app first,
 * so what a reviewer signed cannot change behind them. A close stored without
 * a company covers the whole client file.
 */
export async function assertCloseNotSigned(client: McpClientContext, ...dates: string[]): Promise<void> {
  if (dates.length === 0) return;
  const days = [...new Set(dates)].map((d) => sql`(${d}::date)`);
  const { rows } = await db.execute<{ month: string }>(sql`
    SELECT to_char(period_start, 'YYYY-MM') AS month FROM closes
    WHERE tenant_id = ${client.tenantId} AND (company_id = ${client.companyId} OR company_id IS NULL) AND status = 'closed'
      AND EXISTS (SELECT 1 FROM (VALUES ${sql.join(days, sql`, `)}) AS v(day) WHERE v.day >= period_start AND v.day < period_end)
    ORDER BY period_start LIMIT 1`);
  if (rows[0]) {
    throw new McpToolError('CLOSE_SIGNED_OFF', `The close of ${rows[0].month} is signed off for ${client.companyName}, so this was not done. Undo the sign-off in the app (Practice > Close Review) first.`);
  }
}

async function completeYears(client: McpClientContext): Promise<number[]> {
  const { rows } = await db.execute<{ tax_year: number }>(sql`
    SELECT tax_year FROM tb_status
    WHERE tenant_id = ${client.tenantId} AND company_id = ${client.companyId} AND workflow_state = 'complete' ORDER BY tax_year`);
  return rows.map((r) => Number(r.tax_year));
}

const tbComplete = (year: number) => new McpToolError(
  'TB_COMPLETE', `The ${year} trial balance is marked Complete, so it cannot be changed through MCP. Nothing was changed. Reopen it in the app first.`,
);

/** Refuses a change to the trial balance as of these dates when their fiscal year is marked Complete. */
export async function assertTrialBalanceOpen(client: McpClientContext, dates: readonly string[]): Promise<void> {
  const complete = dates.length > 0 ? await completeYears(client) : [];
  if (complete.length === 0) return;
  for (const d of new Set(dates)) {
    const { taxYear } = await resolvePeriodScope(client.tenantId, client.companyId, { periodEnd: d });
    if (complete.includes(taxYear)) throw tbComplete(taxYear);
  }
}

/** The same for a change that shows in every year, such as the grouping of an account. */
export async function assertNoYearComplete(client: McpClientContext): Promise<void> {
  const [year] = await completeYears(client);
  if (year !== undefined) throw tbComplete(year);
}

/**
 * For every Practice tool that posts, voids or changes something with a date.
 * Refuses all of it when one date is in a month whose close has both
 * sign-offs, or in a year whose trial balance is Complete, also when no
 * closing date is set. Two-step tools call it in `preview`, which runs again
 * at the confirmation; the others call it before they write.
 */
export async function assertNotSignedOff(client: McpClientContext, dates: readonly string[]): Promise<void> {
  await assertCloseNotSigned(client, ...dates);
  await assertTrialBalanceOpen(client, dates);
}
