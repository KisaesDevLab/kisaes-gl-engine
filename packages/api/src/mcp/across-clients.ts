// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// One read across the clients of the person calling, for user tools. Each
// client passes the same checks as a single-client tool call, in the same
// order: the key covers it, MCP is on in the whole client file, no account
// is hidden from the person, permission, then the Practice guards. A client
// that fails one is named with the reason, never left out silently.

import type { McpScope } from '@kis-books/shared';
import { logMcpRequest } from './audit.js';
import { checkScope } from './auth.js';
import { assertAccess, coveredByKey, getUserCompanies, openClient } from './context.js';
import { describeFailure } from './failures.js';
import { assertGuards } from './guards.js';
import type { SessionContext, ToolAccess, ToolContext, ToolGuards } from './registry.js';

export interface AcrossClientsSpec {
  toolName: string;
  scope: McpScope;
  /** A cross-client tool only reads. */
  access: ToolAccess & { action: 'read' };
  /** Omit only for a tool that shows nothing from Practice. */
  guards?: ToolGuards;
  offset?: number;
  /** Clients per page, 1 to 25 (default 10). */
  limit?: number;
}

export interface AcrossClientsResult<T> {
  included: Array<{ company_id: string; company_name: string; data: T }>;
  excluded: Array<{ company_id: string; company_name: string; code: string; reason: string }>;
  /** Clients the credential covers; `included` and `excluded` are this page of them. */
  total: number;
  offset: number;
  next_offset: number | null;
  /** The person's clients outside a restricted key's list: counted, not named (the key may not see them). */
  not_covered_by_key: number;
}

const MAX_PAGE = 25;

export async function readAcrossClients<T>(
  session: SessionContext, spec: AcrossClientsSpec, read: (client: ToolContext) => Promise<T>,
): Promise<AcrossClientsResult<T>> {
  const { auth } = session;
  checkScope(auth, spec.scope);
  const everything = await getUserCompanies(auth.userId);
  const covered = coveredByKey(auth, everything);
  const offset = Math.max(0, spec.offset ?? 0);
  const limit = Math.min(MAX_PAGE, Math.max(1, spec.limit ?? 10));
  const page = covered.slice(offset, offset + limit);

  const included: AcrossClientsResult<T>['included'] = [];
  const excluded: AcrossClientsResult<T>['excluded'] = [];
  for (const company of page) {
    const start = Date.now();
    try {
      const client = await openClient(company, auth.userId);
      assertAccess(client, spec.access);
      if (spec.guards) await assertGuards(client, auth.userId, spec.guards, { write: false });
      const data = await read({ ...client, auth, userId: auth.userId });
      // Logged before it is shown: a client whose row cannot be written is left out.
      await logMcpRequest({
        auth, toolName: spec.toolName, companyId: company.id, status: 'success', durationMs: Date.now() - start,
        ipAddress: session.request?.ipAddress, userAgent: session.request?.userAgent,
      });
      included.push({ company_id: company.id, company_name: company.name, data });
    } catch (err) {
      const failure = describeFailure(err);
      excluded.push({ company_id: company.id, company_name: company.name, code: failure.code, reason: failure.message });
    }
  }
  return {
    included, excluded, total: covered.length, offset,
    next_offset: offset + limit < covered.length ? offset + limit : null,
    not_covered_by_key: everything.length - covered.length,
  };
}
