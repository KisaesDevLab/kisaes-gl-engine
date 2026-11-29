// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The engine gate for agent principals (U-299, agent-allow-list-v1). Runs in
 * apiKeyAuth for every request made with an agent user's key, before any
 * router sees it, so a bridge bug cannot widen access:
 *
 *   1. MCP_OFF (403): the connection is revoked, its key or access is off, or
 *      it was minted before connections were bound to a company. U-300 adds
 *      the MCP / Read switches and unconfirmed connections in
 *      `mcpSwitchesRefusal`.
 *   2. Company binding (S10): the request runs in the connection's company.
 *      X-Company-Id / ?_company are set to it; naming another company
 *      (those, a `company` / `companyId` query, or a top-level body
 *      `companyId`) is 403 MCP_OFF_LIMITS.
 *   3. The allow-list (desktop/route-classes.ts MCP_AGENT_RULES): any route
 *      not listed, of any method, is 403 MCP_OFF_LIMITS. The matched rule
 *      (class, stepKind) is kept on the request for U-300.
 */

import type { Request } from 'express';
import { AppError } from '../utils/errors.js';
import { mcpAgentRuleOf, type McpAgentRoute } from '../desktop/route-classes.js';

export const MCP_OFF = 'MCP_OFF';
export const MCP_OFF_LIMITS = 'MCP_OFF_LIMITS';

declare global {
  namespace Express {
    interface Request {
      /** Agent requests only: the MCP_AGENT_RULES row this request matched (U-299). */
      agentRoute?: McpAgentRoute;
      /** Agent requests only: the company the connection is bound to (S10). */
      agentCompanyId?: string;
    }
  }
}

export type McpOffReason = 'revoked' | 'unbound' | 'switched_off' | 'unconfirmed';

/** 403 MCP_OFF: this AI connection cannot act now (details.reason). */
export function mcpOff(reason: McpOffReason): AppError {
  const message = reason === 'revoked'
    ? 'This AI connection was removed. Connect it again in ClientLedger.'
    : reason === 'unbound'
      ? 'This AI connection needs to be confirmed again in ClientLedger.'
      : 'AI connections are turned off for this company.';
  return new AppError(403, message, MCP_OFF, { reason });
}

/** 403 MCP_OFF_LIMITS: an AI connection may never call this (details.reason). */
export function mcpOffLimits(reason: 'route' | 'company', extra: Record<string, unknown> = {}): AppError {
  return new AppError(
    403,
    reason === 'company'
      ? 'This AI connection works in one company only.'
      : 'An AI connection cannot do this. A person can, in ClientLedger.',
    MCP_OFF_LIMITS,
    { reason, ...extra },
  );
}

/** The live state of an agent's credential, read by apiKeyAuth. */
export interface AgentCredentialState {
  keyActive: boolean;
  keyExpired: boolean;
  userActive: boolean;
  accessActive: boolean;
  /** api_keys.allowed_companies: the one company the connection was minted in. */
  boundCompanyId: string | null;
}

/**
 * Step 1, the part that exists before U-300: a revoked connection (key,
 * agent user or access row turned off, or the key expired) or one with no
 * company is MCP_OFF. Throws; returns the bound company id.
 */
export function assertAgentCredentialLive(state: AgentCredentialState): string {
  if (!state.keyActive || state.keyExpired || !state.userActive || !state.accessActive) throw mcpOff('revoked');
  if (!state.boundCompanyId || state.boundCompanyId.includes(',')) throw mcpOff('unbound');
  return state.boundCompanyId;
}

/**
 * U-300 fills this in from its settings store (`mcp_settings`,
 * `mcp_connections`): MCP off, Read off, or the connection not confirmed
 * (`MCP_OFF` with reason switched_off / unconfirmed), and the per-class
 * switches for the matched route. Until then every live, bound connection
 * passes. Returning an AppError refuses the request.
 */
export async function mcpSwitchesRefusal(_req: Request, _route: McpAgentRoute): Promise<AppError | null> {
  return null;
}

function single(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.length === 1 && typeof v[0] === 'string' ? v[0] : '\u0000many';
  return v === undefined ? undefined : '\u0000other';
}

/** Step 2 (S10): the request runs in `companyId`, whatever it named. */
export function bindAgentCompany(req: Request, companyId: string): void {
  const header = single(req.headers['x-company-id']);
  if (header !== undefined && header.toLowerCase() !== companyId.toLowerCase()) throw mcpOffLimits('company');
  const query = (req.query ?? {}) as Record<string, unknown>;
  for (const key of ['_company', 'company', 'companyId', 'company_id']) {
    const v = single(query[key]);
    if (v === undefined) continue;
    if (key === 'company' && v === 'current') continue;
    if (v.toLowerCase() !== companyId.toLowerCase()) throw mcpOffLimits('company');
  }
  // A top-level body companyId (e.g. a bank rule's scope) must be this
  // company too; null (every company of the file) is refused as well.
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body === 'object' && !Array.isArray(body) && 'companyId' in body) {
    const v = body['companyId'];
    if (typeof v !== 'string' || v.toLowerCase() !== companyId.toLowerCase()) throw mcpOffLimits('company');
  }
  req.headers['x-company-id'] = companyId;
  if (query['_company'] !== undefined) query['_company'] = companyId;
  req.agentCompanyId = companyId;
}

/** Step 3: the allow-list. Throws 403 MCP_OFF_LIMITS for an unlisted route. */
export function assertAgentRoute(req: Request): McpAgentRoute {
  const route = mcpAgentRuleOf(req.method, req.originalUrl || req.url);
  if (!route) throw mcpOffLimits('route');
  req.agentRoute = route;
  return route;
}

/** Steps 2, 3 and the U-300 hook, for a live agent credential bound to `companyId`. */
export async function runAgentGate(req: Request, companyId: string): Promise<void> {
  const route = assertAgentRoute(req);
  bindAgentCompany(req, companyId);
  const refusal = await mcpSwitchesRefusal(req, route);
  if (refusal) throw refusal;
}
