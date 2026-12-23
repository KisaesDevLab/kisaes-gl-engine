// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The name of a bank rule, as a Practice tool may show it. The engine tries a
// rule of one company on the bank lines of its sibling companies too; its name
// is shown only in its own company, as list_bank_rules answers NOT_FOUND for it.

import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { db } from '../db/index.js';
import { conditionalRules } from '../db/schema/index.js';
import type { ToolContext } from './registry.js';
import { untrusted, type UntrustedText } from './untrusted.js';

const SIBLING_RULE = 'A rule of another company in this client file';

export interface RuleLabels {
  /** The rule belongs to a sibling company. */
  hidden: (ruleId: string | null | undefined) => boolean;
  name: (ruleId: string | null | undefined, name: string | null | undefined) => UntrustedText | string | null;
}

export async function ruleLabels(ctx: ToolContext): Promise<RuleLabels> {
  const rows = await db.select({ id: conditionalRules.id }).from(conditionalRules).where(and(
    eq(conditionalRules.tenantId, ctx.tenantId), isNotNull(conditionalRules.companyId), ne(conditionalRules.companyId, ctx.companyId),
  ));
  const siblings = new Set(rows.map((r) => r.id));
  const hidden = (ruleId: string | null | undefined) => !!ruleId && siblings.has(ruleId);
  return { hidden, name: (ruleId, name) => (hidden(ruleId) ? SIBLING_RULE : untrusted(name, 'rule name')) };
}
