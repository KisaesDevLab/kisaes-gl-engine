// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { sql } from 'drizzle-orm';
import type { FindingDraft } from '@kis-books/shared';
import { db } from '../../../db/index.js';
import type { CheckHandler } from './index.js';
import { money, summaryLine } from './present.js';
import { hasPeriod } from './period.js';
import { threshold1099Resolver } from '../../company-1099-thresholds.service.js';

// `vendor_1099_threshold_no_w9` — vendors paid ≥$600 YTD with
// no tax_id on file. Phase 12 (1099 Center) will add the W-9
// request workflow; this check just flags the gap today.
// Threshold: a firm's own thresholdAmount when set, else the year's general
// 1099 figure as the 1099 Center uses it ($600 through 2025, $2,000 from
// 2026; a company's NEC-1 override wins), for the close period's year.
export const handler: CheckHandler = async (tenantId, companyId, params): Promise<FindingDraft[]> => {
  const year = hasPeriod(params)
    ? Number(String(params.periodStart).slice(0, 4))
    : new Date().getUTCFullYear();
  const threshold = params['thresholdAmount'] !== undefined
    ? Number(params['thresholdAmount'])
    : Number((await threshold1099Resolver(tenantId, companyId)).general(year));
  const excludeCard = params['excludeCardSpend'] !== false;
  const companyClause = companyId
    ? sql`AND t.company_id = ${companyId}`
    : sql``;

  // Sum YTD vendor payments per vendor; flag those above the
  // threshold whose contact lacks a tax_id AND has no operator-
  // set exclusion on file. Excluded vendors (e.g. "corporation per
  // W-9") are deliberately omitted — they were already triaged.
  const result = await db.execute<{ contact_id: string; display_name: string; total_paid: string }>(sql`
    SELECT
      c.id AS contact_id,
      c.display_name,
      SUM(t.total)::TEXT AS total_paid
    FROM transactions t
    JOIN contacts c ON c.id = t.contact_id
    LEFT JOIN vendor_1099_profile vp ON vp.contact_id = c.id
    WHERE t.tenant_id = ${tenantId}
      ${companyClause}
      AND t.txn_type IN ('expense', 'bill_payment', 'check')
      AND t.status = 'posted'
      ${hasPeriod(params)
        // Calendar year of the close period, through the period end.
        ? sql`AND t.txn_date >= date_trunc('year', ${params.periodStart as string}::date) AND t.txn_date < ${params.periodEnd as string}::date`
        : sql`AND EXTRACT(YEAR FROM t.txn_date) = EXTRACT(YEAR FROM now())`}
      -- Card payments are reported on the processor's 1099-K, not by the
      -- payer, so by default they don't count toward the $600 (Double's
      -- "Exclude CC spend"). Set excludeCardSpend=false to count them.
      ${excludeCard ? sql`AND NOT EXISTS (
        SELECT 1 FROM journal_lines cl
        JOIN accounts ca ON ca.id = cl.account_id
        WHERE cl.transaction_id = t.id
          AND COALESCE(cl.credit, 0) > 0
          AND ca.detail_type = 'credit_card'
      )` : sql``}
      AND c.contact_type = 'vendor'
      AND (c.tax_id IS NULL OR c.tax_id = '')
      AND vp.exclusion_reason IS NULL
    GROUP BY c.id, c.display_name
    HAVING SUM(t.total) >= ${threshold}
    LIMIT 200
  `);

  return (result.rows as Array<{ contact_id: string; display_name: string; total_paid: string }>).map((r) => ({
    checkKey: 'vendor_1099_threshold_no_w9',
    vendorId: r.contact_id,
    payload: {
      summary: summaryLine(r.display_name, `${money(r.total_paid)} paid this year`),
      vendorName: r.display_name,
      totalPaidYTD: r.total_paid,
      threshold,
      reason: `"${r.display_name}" has been paid ${money(r.total_paid)} this year — over the ${money(threshold)} 1099 reporting floor — and there is no tax ID / W-9 on file.`,
      suggestion: 'Request a W-9 from the vendor now and record the tax ID on the vendor record. January 1099-NEC filing requires it, and chasing W-9s after year-end is much harder. If the vendor is a corporation and exempt, record the exclusion in the 1099 Center so this stops flagging.',
    },
  }));
};
