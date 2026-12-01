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
import { mcpAgentRuleOf, mcpClassForBody, type McpAgentRoute } from '../desktop/route-classes.js';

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
export function mcpOff(reason: McpOffReason, extra: Record<string, unknown> = {}): AppError {
  const message = reason === 'revoked'
    ? 'This AI connection was removed. Connect it again in ClientLedger.'
    : reason === 'unbound' || reason === 'unconfirmed'
      ? 'This AI connection needs to be confirmed again in ClientLedger.'
      : 'AI connections are turned off for this company.';
  return new AppError(403, message, MCP_OFF, { reason, ...extra });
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

/** The agent's own Activity routes (U-300): they need MCP on, not the Read switch. */
function isActivityRoute(route: McpAgentRoute): boolean {
  return route.pattern.includes(' /api/v1/mcp-actions');
}

/**
 * What a connection being removed may still do: read its rows, report a
 * failure, and send the steps of a change already applying (the binding
 * checks the row is applying).
 */
function allowedWhileRevoking(route: McpAgentRoute): boolean {
  return route.pattern.startsWith('GET /api/v1/mcp-actions') || route.pattern === 'POST /api/v1/mcp-actions/{id}/fail'
    || route.pattern === 'POST /api/v1/mcp-actions/{id}/interrupt' || route.cls !== 'read';
}

/** The agent's ways out of `applying`: fail, interrupt, and compensation (whose pseudo-rule is the fail pattern). */
function isLeaveApplyingRoute(route: McpAgentRoute): boolean {
  return route.pattern === 'POST /api/v1/mcp-actions/{id}/fail' || route.pattern === 'POST /api/v1/mcp-actions/{id}/interrupt';
}

/**
 * U-300 (mcp-store-v1): the settings store (`mcp_settings`,
 * `mcp_connections`). MCP off, the connection not confirmed (after a
 * restore) or being removed, or the matched route's class switched off, is
 * 403 MCP_OFF (reason switched_off with the class / unconfirmed / revoked).
 * The agent's own Activity routes need only MCP on. Returning an AppError
 * refuses the request.
 */
export async function mcpSwitchesRefusal(req: Request, route: McpAgentRoute): Promise<AppError | null> {
  const companyId = req.agentCompanyId;
  if (!companyId) return mcpOff('unbound');
  const { loadConnection, loadSettings, classOn } = await import('./mcp-store.service.js');
  const { db } = await import('../db/index.js');
  const conn = await loadConnection(db, req.tenantId, req.userId);
  if (!conn || conn.companyId.toLowerCase() !== companyId.toLowerCase() || conn.needsConfirm) return mcpOff('unconfirmed');
  if (conn.revoking && !allowedWhileRevoking(route)) return mcpOff('revoked');
  // A11 review: a change already applying must be able to leave `applying` when MCP (or a class) is turned
  // off mid-apply: its /fail, /interrupt and compensation calls (the compensation pseudo-rule is the /fail
  // pattern) stay allowed. They act only on the connection's own applying rows (lockOwn / the binding);
  // every further step is refused by the switch below.
  if (isLeaveApplyingRoute(route)) return null;
  const settings = await loadSettings(db, req.tenantId, companyId);
  if (!settings.enabled) return mcpOff('switched_off');
  if (isActivityRoute(route)) return null;
  if (!classOn(settings, route.cls)) return mcpOff('switched_off', { class: route.cls });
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
  // company-scope-v2: a report run over every company of the file (scope=consolidated) reads other companies too.
  const scope = query['scope'];
  if ((Array.isArray(scope) ? scope : [scope]).some((v) => typeof v === 'string' && v.trim().toLowerCase() === 'consolidated')) {
    throw mcpOffLimits('company');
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

/** `format` values that make a route answer with a file instead of JSON (reports: csv, pdf; others for safety). */
export const AGENT_FILE_FORMATS: ReadonlySet<string> = new Set([
  'csv', 'tsv', 'pdf', 'xlsx', 'xls', 'ods', 'html', 'htm', 'txt', 'text', 'xml', 'zip', 'docx', 'ofx', 'qfx', 'qbo', 'iif',
]);

/**
 * A11 security review 2 (M1): an agent reads JSON only (redaction covers
 * only JSON). A `format` (query or JSON body) naming a file format is 400
 * MCP_FORMAT {format}; `format` values that pick a JSON layout (a
 * statement's open_item, ...) pass. agent-redact.ts refuses any non-JSON
 * body that still starts.
 */
export function assertAgentFormat(req: Request): void {
  const values: unknown[] = [];
  const query = (req.query ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(query)) if (k.toLowerCase() === 'format' || k.toLowerCase() === 'export') values.push(...(Array.isArray(v) ? v : [v]));
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body === 'object' && !Array.isArray(body) && 'format' in body) values.push(body['format']);
  for (const v of values) {
    const f = typeof v === 'string' ? v.trim().toLowerCase().replace(/^\./, '') : v;
    if (typeof f !== 'string' || AGENT_FILE_FORMATS.has(f) || f.includes('/')) {
      throw new AppError(400, 'An AI connection reads reports as data only (no CSV, PDF or spreadsheet files).', 'MCP_FORMAT',
        { format: typeof f === 'string' ? f.slice(0, 20) : null });
    }
  }
}

/** The pseudo-rule of a compensation call: needs MCP on (like the Activity routes), allowed while revoking. */
const COMPENSATION_ROUTE: McpAgentRoute = { pattern: 'POST /api/v1/mcp-actions/{id}/fail', cls: 'read', stepKind: 'none' };

/** Steps 2, 3 and the U-300 hook, for a live agent credential bound to `companyId`. */
export async function runAgentGate(req: Request, companyId: string): Promise<void> {
  // A11 security review S1: no full tax ID or bank number in any answer to an agent.
  const { redactAgentResponses } = await import('./agent-redact.js');
  redactAgentResponses(req);
  // U-302 (mcp-undo-v1): the agent reversing its own committed step of an applying change (compensation). Only the
  // reversal routes of mcp-undo.ts, only for an entity that row's own steps recorded; the route allow-list and the
  // class switch (Delete/Void) are bypassed for that call only. MCP must be on; a connection being removed may still compensate.
  const { isCompensationRequest, bindAgentCompensation } = await import('./mcp-undo.js');
  if (isCompensationRequest(req)) {
    bindAgentCompany(req, companyId);
    const refusal = await mcpSwitchesRefusal(req, COMPENSATION_ROUTE);
    if (refusal) throw refusal;
    req.agentRoute = COMPENSATION_ROUTE;
    await bindAgentCompensation(req);
    return;
  }
  const listed = assertAgentRoute(req);
  // mcp-classes-v2 (Q-334): a body field can make the request Create (a reconciliation start with charges).
  const route: McpAgentRoute = { ...listed, cls: mcpClassForBody(listed, req.body) };
  req.agentRoute = route;
  assertAgentFormat(req);
  bindAgentCompany(req, companyId);
  const refusal = await mcpSwitchesRefusal(req, route);
  if (refusal) throw refusal;
  // U-300 (mcp-step-ledger-v1, S13): every write names an applying action and matches its next step.
  if (route.cls !== 'read') {
    const { bindAgentWrite } = await import('./mcp-step-ledger.js');
    await bindAgentWrite(req, route);
  }
}
