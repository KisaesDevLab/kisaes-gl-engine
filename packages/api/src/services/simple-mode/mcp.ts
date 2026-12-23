// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { SimpleModeKind } from '@kis-books/shared';

/**
 * Simple Mode classes of the MCP write tools (U-344). MCP tools call the
 * services directly, so the route doors never see them: mcp/server.ts runs
 * the same check with the person behind the connection (an MCP caller is
 * judged as its user, MODULE.md D9 / ClientLedger Q-ADD13q). Every company
 * write tool is classified once (simple-mode.routes.test.ts): in this table,
 * or, for the Practice tool families, in the tool's own `simpleMode` field
 * (mcp/registry.ts), so families never edit one shared list. null: the tool
 * makes nothing Simple Mode hides.
 *
 * `kind` is a kind or a resolver over the tool's arguments:
 * - `txn-arg`: the stored type of the transaction named by `arg`.
 * - `deposit-lines`: a Bank Deposit when a line posts to Payments Clearing.
 * - `feed-arg` / `feed-list`: a feed line posted to Payments Clearing (the
 *   `account_id` argument or the line's staged account).
 */
export interface McpSimpleModeDoor {
  op: 'create' | 'edit';
  kind: SimpleModeKind | 'txn-arg' | 'deposit-lines' | 'feed-arg' | 'feed-list';
  arg?: string;
}

const C = 'create' as const;
const E = 'edit' as const;

export const MCP_SIMPLE_MODE: Readonly<Record<string, McpSimpleModeDoor | null>> = {
  create_contact: null,
  create_expense: null,
  create_transfer: null,
  write_check: null,
  create_journal_entry: { op: C, kind: 'journal_entry' },
  void_transaction: { op: E, kind: 'txn-arg', arg: 'transaction_id' },
  tag_transaction: { op: E, kind: 'txn-arg', arg: 'transaction_id' },
  set_transaction_tag: { op: E, kind: 'txn-arg', arg: 'transaction_id' },
  create_cash_sale: { op: C, kind: 'cash_sale' },
  create_item: { op: C, kind: 'item' },
  create_invoice: { op: C, kind: 'invoice' },
  send_invoice: { op: E, kind: 'invoice' },
  record_payment: { op: C, kind: 'customer_payment' },
  create_deposit: { op: C, kind: 'deposit-lines' },
  sync_bank_connection: null,
  categorize_feed_item: { op: C, kind: 'feed-arg', arg: 'feed_item_id' },
  match_feed_item: { op: C, kind: 'bank_match' },
  exclude_feed_item: null,
  bulk_approve_feed_items: { op: C, kind: 'feed-list', arg: 'feed_item_ids' },
  bulk_set_bank_feed_tag: null,
  start_reconciliation: null,
  update_reconciliation_lines: null,
  update_reconciliation: null,
  refresh_reconciliation: null,
  auto_clear_reconciliation: null,
  complete_reconciliation: null,
  cancel_reconciliation: null,
  undo_reconciliation: null,
  create_bill: { op: C, kind: 'bill' },
  void_bill: { op: E, kind: 'bill' },
  pay_bills: { op: C, kind: 'bill_payment' },
  void_bill_payment: { op: E, kind: 'bill_payment' },
  create_vendor_credit: { op: C, kind: 'vendor_credit' },
  post_recurring_now: { op: C, kind: 'recurring' },
};
