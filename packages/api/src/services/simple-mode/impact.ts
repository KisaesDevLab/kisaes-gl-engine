// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * U-346 (simple-mode-impact-v1): what Simple Mode would hide in a company,
 * for the confirmation shown before turning it on. Nothing is changed;
 * these are counts only. Transactions and items with no company count
 * toward every company of the tenant.
 */

import { sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { positionDesc } from '../inventory-position.js';

export interface SimpleModeImpact {
  /** Posted invoices not paid or void. */
  openInvoices: number;
  /** Posted bills with a balance due. */
  unpaidBills: number;
  /** Active items of any kind. */
  activeItems: number;
  /** Active inventory parts with a quantity on hand above 0 in this company. */
  inventoryItemsOnHand: number;
}

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

export async function simpleModeImpact(tenantId: string, companyId: string): Promise<SimpleModeImpact> {
  const res = await db.execute(sql`
    SELECT
      (SELECT COUNT(*)::int FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND (t.company_id = ${companyId} OR t.company_id IS NULL)
          AND t.txn_type = 'invoice' AND t.status = 'posted'
          AND COALESCE(t.invoice_status, '') NOT IN ('paid', 'void')) AS open_invoices,
      (SELECT COUNT(*)::int FROM transactions t
        WHERE t.tenant_id = ${tenantId} AND (t.company_id = ${companyId} OR t.company_id IS NULL)
          AND t.txn_type = 'bill' AND t.status = 'posted'
          AND COALESCE(t.balance_due, 0) > 0) AS unpaid_bills,
      (SELECT COUNT(*)::int FROM items i
        WHERE i.tenant_id = ${tenantId} AND (i.company_id = ${companyId} OR i.company_id IS NULL)
          AND COALESCE(i.is_active, true)) AS active_items,
      (SELECT COUNT(*)::int FROM (
        SELECT DISTINCT ON (m.item_id) m.item_id, m.running_qty
        FROM inventory_movements m
        JOIN items i ON i.id = m.item_id AND i.tenant_id = m.tenant_id
        WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.voided = false
          AND i.item_type = 'inventory_part' AND COALESCE(i.is_active, true)
        ORDER BY m.item_id, ${positionDesc('m')}
      ) last WHERE last.running_qty > 0) AS inventory_on_hand
  `);
  const r = rowsOf<{ open_invoices: number; unpaid_bills: number; active_items: number; inventory_on_hand: number }>(res)[0]!;
  return {
    openInvoices: Number(r.open_invoices),
    unpaidBills: Number(r.unpaid_bills),
    activeItems: Number(r.active_items),
    inventoryItemsOnHand: Number(r.inventory_on_hand),
  };
}
