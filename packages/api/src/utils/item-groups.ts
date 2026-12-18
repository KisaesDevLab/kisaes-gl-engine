// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Group items on sales forms (item-groups-v1, ClientLedger U-339). Pure
 * rules shared by the pricing step (utils/invoice-compute.ts) and the ledger
 * gate (ledger.service postTransaction / updateTransaction).
 *
 * A line may carry `group: {key, role}`. The header names an item of kind
 * group (a $0 line, unit_price_source 'group', with groupQuantity and
 * printMembers); its members follow it right away under the same key and
 * are ordinary priced lines. Keys are integers 1-32767, unique within the
 * document; a group has 1 to 50 members and no nesting. A member is never a
 * group, discount or subtotal item, a line without an item, or a billable
 * cost. Anything else is 400 GROUP_INVALID {key, reason}. Group items are
 * sales-form items: invoices, sales receipts (cash_sale) and credit memos
 * only; on any other transaction type 400 GROUP_NOT_ALLOWED.
 */

import { AppError } from './errors.js';

export type GroupRole = 'header' | 'member';
export interface LineGroup { key: number; role: GroupRole }

export const GROUP_MAX_MEMBERS = 50;
export const GROUP_KEY_MAX = 32767;
/** The transaction types a group may appear on (Q-P47e). */
export const GROUP_TXN_TYPES: readonly string[] = ['invoice', 'cash_sale', 'credit_memo'];
/** The item kinds a member may not be. */
const NOT_A_MEMBER = new Set(['group', 'discount', 'subtotal']);

export interface GroupCheckLine {
  /** The line's item kind; null for a line without an item (or one the caller doesn't know). */
  itemType: string | null;
  group?: LineGroup | null;
  /** A billable cost line (invoices, U-128). */
  billable?: boolean;
  /** Header-only fields: sent on a member they are refused. */
  groupQuantity?: unknown;
  printMembers?: unknown;
}

export function groupInvalid(key: number | null, reason: string, message: string): AppError {
  return AppError.badRequest(message, 'GROUP_INVALID', { key, reason });
}

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

/**
 * Checks the group structure of a document's lines, in order. Lines that
 * neither carry a group nor name a group item are skipped, so an A/R or tax
 * line between documents' form lines is fine anywhere but inside a group.
 */
export function assertGroupStructure(lines: readonly GroupCheckLine[]): void {
  const seen = new Set<number>();
  let open: { key: number; members: number } | null = null;
  const close = () => {
    if (open && open.members === 0) {
      throw groupInvalid(open.key, 'no_members', `Group ${open.key} has no member lines; a group's members follow its header line.`);
    }
    open = null;
  };
  lines.forEach((l) => {
    const g = l.group ?? null;
    if (!g) {
      if (l.itemType === 'group') {
        throw groupInvalid(null, 'group_item_not_header', 'A group item goes on its own header line, with group {key, role: "header"}. Reload the form and send its group lines.');
      }
      close();
      if (present(l.groupQuantity) || present(l.printMembers)) {
        throw groupInvalid(null, 'header_fields_on_line', 'groupQuantity and printMembers go on a group header line only.');
      }
      return;
    }
    if (!Number.isInteger(g.key) || g.key < 1 || g.key > GROUP_KEY_MAX) {
      throw groupInvalid(null, 'bad_key', `A group key is a whole number from 1 to ${GROUP_KEY_MAX}.`);
    }
    if (g.role === 'header') {
      close();
      if (l.itemType !== 'group') throw groupInvalid(g.key, 'header_not_group', `The header of group ${g.key} must name a group item.`);
      if (seen.has(g.key)) throw groupInvalid(g.key, 'duplicate_key', `Group key ${g.key} is used twice on this document.`);
      seen.add(g.key);
      open = { key: g.key, members: 0 };
      return;
    }
    if (g.role !== 'member') throw groupInvalid(g.key, 'bad_role', 'A group role is "header" or "member".');
    const current = open as { key: number; members: number } | null;
    if (!current || current.key !== g.key) {
      throw groupInvalid(g.key, 'member_without_header', `A member of group ${g.key} must come right after its header line or another member of the group.`);
    }
    if (l.itemType === 'group') throw groupInvalid(g.key, 'nested_group', 'A group can not hold another group.');
    if (l.billable || l.itemType === null || NOT_A_MEMBER.has(l.itemType)) {
      throw groupInvalid(g.key, 'member_kind', `A member of group ${g.key} must be a service, non-inventory, other charge or inventory item line (not a discount, subtotal or billable cost).`);
    }
    if (present(l.groupQuantity) || present(l.printMembers)) {
      throw groupInvalid(g.key, 'header_fields_on_line', 'groupQuantity and printMembers go on a group header line only.');
    }
    current.members += 1;
    if (current.members > GROUP_MAX_MEMBERS) {
      throw groupInvalid(g.key, 'too_many_members', `A group has at most ${GROUP_MAX_MEMBERS} members.`);
    }
  });
  close();
}

/** A group quantity: above 0, at most 4 places (8 whole digits). Omitted is 1. */
export function parseGroupQuantity(value: unknown, key: number): string {
  if (!present(value)) return '1';
  const s = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  if (!/^\d{1,8}(\.\d{1,4})?$/.test(s) || /^0+(\.0+)?$/.test(s)) {
    throw groupInvalid(key, 'bad_quantity', `groupQuantity of group ${key} must be above 0 with at most 4 decimal places.`);
  }
  return s;
}
