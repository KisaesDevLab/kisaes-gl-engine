// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// One overview across the caller's clients. Reads only.
//
// readAcrossClients opens each client with every check a single-client
// Practice tool has (MCP on, nothing hidden, staff only, AI consent). What
// it cannot know is which figure needs what, so each part below repeats the
// demands of the single-client tool that shows the same figure: its scope,
// its permission and its feature flag. A part that may not be shown is null
// with the reason; the rest of the client is still shown.
//
// The figures come from the services those tools use. Nothing is computed here.

import { z } from 'zod';
import type { McpScope, PracticeFeatureFlagKey, ResourceKey } from '@kis-books/shared';
import { practiceFlagEnabled } from '../middleware/practice-access.js';
import { getCashPosition, getPayablesSummary, getReceivablesSummary } from '../services/dashboard.service.js';
import * as docRequests from '../services/recurring-doc-request.service.js';
import { buildProfitAndLoss } from '../services/report.service.js';
import { getClose } from '../services/review-checks/close.service.js';
import { getSuspenseSummary } from '../services/suspense.service.js';
import { readAcrossClients } from './across-clients.js';
import { checkScope } from './auth.js';
import { monthInput, monthRange, realDate } from './close-month.js';
import { assertAccess } from './context.js';
import { describeFailure } from './failures.js';
import { McpToolError, optDate, optInt, userTool, type ToolContext } from './registry.js';
import { offsetArg } from './tb-payroll-shared.js';

interface Period { month: string; start: string; end: string; basis: 'accrual' | 'cash' }

/**
 * The dashboard figures carry no company, so in a file with several
 * companies they would be shown as each company's own.
 */
function assertOwnFile(ctx: ToolContext): void {
  if (ctx.readCompanyId) {
    throw new McpToolError('SHARED_FILE', `${ctx.companyName} shares its client file with another company, and this balance is kept for the whole file.`);
  }
}

interface Part {
  /** Scope of the single-client tool; practice_read, which every call has, when left out. */
  scope?: McpScope;
  resources: readonly ResourceKey[];
  flag?: PracticeFeatureFlagKey;
  read: (ctx: ToolContext, period: Period) => Promise<unknown>;
}

const PARTS = {
  // get_close_status
  close: {
    resources: ['banking'], flag: 'CLOSE_REVIEW_V1',
    read: async (ctx, { month }) => {
      const { start, end } = monthRange(month);
      const c = await getClose(ctx.tenantId, ctx.companyId, start, end);
      return { status: c.status, open_findings: c.openFindings, checks_were_run: c.hasRun };
    },
  },
  // get_uncategorized_summary
  uncategorized: {
    resources: ['banking'], flag: 'UNCATEGORIZED_REVIEW_V1',
    read: async (ctx) => {
      const s = await getSuspenseSummary(ctx.tenantId, ctx.readCompanyId);
      return { bank_lines_not_posted: s.unpostedCount, transactions_in_suspense: s.transactionCount };
    },
  },
  // list_document_requests
  document_requests: {
    resources: ['contacts'], flag: 'RECURRING_DOC_REQUESTS_V1',
    read: async (ctx) => {
      const c = await docRequests.dashboardCounts(ctx.tenantId, ctx.readCompanyId);
      return { overdue: c.overdue, open: c.openRequests, received_not_reviewed: c.unreadSubmissions };
    },
  },
  // get_cash_position
  cash: {
    scope: 'read', resources: ['dashboard'],
    read: async (ctx) => {
      assertOwnFile(ctx);
      return (await getCashPosition(ctx.tenantId, { exact: true })).totalBank;
    },
  },
  // get_receivables_summary
  receivables: {
    scope: 'read', resources: ['dashboard'],
    read: async (ctx) => {
      assertOwnFile(ctx);
      return (await getReceivablesSummary(ctx.tenantId, { exact: true })).totalOutstanding;
    },
  },
  // get_payables_summary
  payables: {
    scope: 'read', resources: ['dashboard'],
    read: async (ctx) => {
      assertOwnFile(ctx);
      return (await getPayablesSummary(ctx.tenantId, { exact: true })).totalOwed;
    },
  },
  // run_profit_loss
  profit: {
    scope: 'reports', resources: ['reports', 'financial_reports'],
    read: async (ctx, { start, end, basis }) =>
      (await buildProfitAndLoss(ctx.tenantId, start, end, basis, ctx.readCompanyId, null, null, { exactAmounts: true })).netIncomeExact,
  },
} as const satisfies Record<string, Part>;

type PartName = keyof typeof PARTS;
interface NotShown { code: string; reason: string }

async function readClient(ctx: ToolContext, period: Period) {
  const shown = {} as Record<PartName, unknown>;
  const notShown: Partial<Record<PartName, NotShown>> = {};
  await Promise.all((Object.entries(PARTS) as Array<[PartName, Part]>).map(async ([name, part]) => {
    shown[name] = null;
    try {
      if (part.scope) checkScope(ctx.auth, part.scope);
      assertAccess(ctx, { resources: part.resources, action: 'read' });
      if (part.flag && !(await practiceFlagEnabled(ctx.tenantId, part.flag))) {
        throw new McpToolError('FEATURE_OFF', `This Practice feature (${part.flag}) is turned off for ${ctx.companyName}.`);
      }
      shown[name] = await part.read(ctx, period);
    } catch (err) {
      const f = describeFailure(err);
      notShown[name] = { code: f.code, reason: f.message };
    }
  }));
  return { shown, notShown };
}

function periodOf(p: { month: string; start_date?: string; end_date?: string; basis?: 'accrual' | 'cash' }): Period {
  if ((p.start_date === undefined) !== (p.end_date === undefined)) {
    throw new McpToolError('INVALID_PARAMS', 'Give start_date and end_date together, or neither to use the month.');
  }
  const next = new Date(`${monthRange(p.month).end}T00:00:00Z`);
  const start = p.start_date ?? p.month;
  const end = p.end_date ?? new Date(next.getTime() - 86_400_000).toISOString().slice(0, 10);
  if (!realDate(start) || !realDate(end) || start > end) {
    throw new McpToolError('INVALID_PARAMS', 'start_date and end_date must be real dates, the start not after the end.');
  }
  return { month: p.month, start, end, basis: p.basis ?? 'accrual' };
}

userTool('get_clients_overview', {
  title: 'Overview of all clients',
  description: 'One line per client you can open: month-end close status and open review findings, bank lines and suspense items waiting, overdue document requests, '
    + 'and cash, receivables, payables and net profit. A figure you may not see in a client is null, with the reason under not_shown: null never means zero. '
    + 'Clients that could not be opened are named under left_out with the reason. Paged; next_offset says where to go on. '
    + 'Cash, receivables (open invoices) and payables (open bills) are as they stand now, as on the dashboard; only the profit follows the period. Reads only.',
  input: {
    month: monthInput(),
    start_date: optDate('First day of the profit period; the month when omitted'),
    end_date: optDate('Last day of the profit period; the end of the month when omitted'),
    basis: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(['accrual', 'cash']).optional()).describe('Basis of the profit; accrual when omitted'),
    limit: optInt('Clients per page (default 10)', 25),
    offset: offsetArg,
  },
  scope: 'practice_read', readOnly: true,
  handler: async (p, session) => {
    const period = periodOf(p);
    const r = await readAcrossClients(session, {
      toolName: 'get_clients_overview', scope: 'practice_read',
      // Each part names its own permission and flag; guards still keep out portal users, the read-only role and clients without AI consent.
      access: { resources: [], action: 'read' }, guards: { flags: [] },
      offset: p.offset, limit: p.limit,
    }, (client) => readClient(client, period));
    return {
      close_month: period.month, profit_period: { start_date: period.start, end_date: period.end, basis: period.basis },
      clients: r.included.map(({ company_id, company_name, data }) => ({
        company_id, company_name, ...data.shown, ...(Object.keys(data.notShown).length > 0 ? { not_shown: data.notShown } : {}),
      })),
      left_out: r.excluded,
      total: r.total, offset: r.offset, next_offset: r.next_offset, not_covered_by_key: r.not_covered_by_key,
    };
  },
});
