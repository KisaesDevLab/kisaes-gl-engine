// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Agent principals (U-297, agent-principal-v1).
 *
 * An agent is a `users` row with user_type 'agent': a no-login principal the
 * engine mints, with its one API key, when a signed-in human admin creates an
 * MCP connection (services/agent-principal.service.ts). Its kind travels in
 * `req.principalKind` and in this AsyncLocalStorage store, never in
 * `req.userType` (which stays 'staff', so every staff and template path
 * resolves as before). Code far from the request reads the store:
 *   - the audit writer stamps `origin` ('mcp:<agent user id>') and
 *     `action_id` on the agent's rows (middleware/audit.ts);
 *   - the owner-only powers (Q-332: users and roles, the closing date and its
 *     password, backup / restore / export) answer false for an agent even
 *     with an owner role (`isAgentPrincipal`).
 *
 * Human requests run with no store, exactly as before.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../utils/errors.js';
import type { McpStepCtx, SupersedeCtx } from './mcp-step-ledger.js';
import type { ReversalCtx } from './mcp-undo.js';

export type PrincipalKind = 'human' | 'agent';

export interface PrincipalContext {
  kind: PrincipalKind;
  userId: string;
  /** Agent only: 'mcp:<agent user id>'. */
  origin: string | null;
  /** The agent action this request belongs to, once validated (U-300). */
  actionId: string | null;
  /** U-300 (mcp-step-ledger-v1): the bound step of an agent write; recorded in the posting transaction. */
  step?: McpStepCtx | null;
  /** U-300: a person's save that supersedes their claimed change (kind 'human'). */
  supersede?: SupersedeCtx | null;
  /** U-302 (mcp-undo-v1): an agent's compensation or a person's undo of an action; recorded in the posting transaction. */
  reversal?: ReversalCtx | null;
}

declare global {
  namespace Express {
    interface Request {
      /** 'agent' for an agent user's API key (U-297); unset for everyone else. */
      principalKind?: PrincipalKind;
      /** Agent only: the audit origin ('mcp:<agent user id>'). */
      principalOrigin?: string;
      /** Agent only: the validated action id (set by setPrincipalActionId). */
      principalActionId?: string;
    }
  }
}

const storage = new AsyncLocalStorage<PrincipalContext>();

/** The audit origin of an agent user: its connection id is its user id. */
export function agentOrigin(agentUserId: string): string {
  return `mcp:${agentUserId}`;
}

/** Runs `fn` with `ctx` as the current principal. */
export function runWithPrincipal<T>(ctx: PrincipalContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** The current principal (agent requests and the jobs that copy them), if any. */
export function currentPrincipal(): PrincipalContext | undefined {
  return storage.getStore();
}

/** A copy of the current principal, for a background job to run under (`runWithPrincipal`). */
export function capturePrincipal(): PrincipalContext | undefined {
  const s = storage.getStore();
  return s ? { ...s } : undefined;
}

/**
 * True when the request (or, without one, the current async context) is an
 * agent principal. Both are checked so a guard holds even where a parser
 * lost the async context.
 */
export function isAgentPrincipal(req?: { principalKind?: PrincipalKind }): boolean {
  return req?.principalKind === 'agent' || storage.getStore()?.kind === 'agent';
}

/**
 * company-scope-v2: the company an AI connection's reads keep to (the one
 * its key is bound to, set by the agent gate); undefined for people, whose
 * reads of shared lists (the chart, contacts, items) stay the whole file.
 */
export function agentReadCompany(req: { principalKind?: PrincipalKind; agentCompanyId?: string }): string | undefined {
  if (!isAgentPrincipal(req)) return undefined;
  // Fail closed: the gate refuses an unbound connection before this; never read unscoped as an agent.
  if (!req.agentCompanyId) throw agentNotAllowed();
  return req.agentCompanyId;
}

const UUID_RE =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs the rest of the request in the agent's store. A person's request runs
 * with no store, except one carrying `X-CL-Supersedes` (U-300), which runs in
 * a 'human' store holding it for the posting transaction.
 */
export function runAsPrincipal(req: Request, next: () => void): void {
  if (req.principalKind !== 'agent') {
    const header = req.headers['x-cl-supersedes'];
    // U-302: a person's undo of an action (checked by bindHumanReversal in authenticate).
    if (req.mcpReversal && req.userId && header === undefined) {
      runWithPrincipal({ kind: 'human', userId: req.userId, origin: null, actionId: req.mcpReversal.actionId, step: null, supersede: null, reversal: req.mcpReversal }, next);
      return;
    }
    if (header === undefined || !req.userId) {
      next();
      return;
    }
    if (typeof header !== 'string' || !UUID_RE.test(header)) throw AppError.badRequest('X-CL-Supersedes must be a change id', 'VALIDATION_ERROR');
    // The same object across a request's authenticate calls, so the save flips the row once.
    if (!req.mcpSupersede) {
      req.mcpSupersede = { actionId: header.toLowerCase(), tenantId: req.tenantId, userId: req.userId };
      supersedeWatcher?.(req, req.mcpSupersede);
    }
    runWithPrincipal({ kind: 'human', userId: req.userId, origin: null, actionId: null, step: null, supersede: req.mcpSupersede }, next);
    return;
  }
  runWithPrincipal({
    kind: 'agent',
    userId: req.userId,
    origin: req.principalOrigin ?? agentOrigin(req.userId),
    actionId: req.principalActionId ?? null,
    step: req.mcpStep ?? null,
    reversal: req.mcpReversal ?? null,
  }, next);
}

let supersedeWatcher: ((req: Request, c: SupersedeCtx) => void) | null = null;
/** mcp-step-ledger.ts registers its response hook here (no import cycle). */
export function setSupersedeWatcher(fn: (req: Request, c: SupersedeCtx) => void): void {
  supersedeWatcher = fn;
}

/**
 * Names the agent action the rest of this request belongs to. For the U-300
 * gate, after it has checked the action against the agent's own rows; never
 * from a header alone. Throws for a non-agent request.
 */
export function setPrincipalActionId(req: Request, actionId: string): void {
  if (req.principalKind !== 'agent') throw new Error('setPrincipalActionId: not an agent request');
  req.principalActionId = actionId;
  const s = storage.getStore();
  if (s && s.kind === 'agent' && s.userId === req.userId) {
    s.actionId = actionId;
    if (req.mcpStep) s.step = req.mcpStep;
    if (req.mcpReversal) s.reversal = req.mcpReversal;
  }
}

/** Audit columns for the current principal: both null for a human. */
export function auditPrincipalColumns(): { origin: string | null; actionId: string | null } {
  const s = storage.getStore();
  // U-302: a person's undo carries the action id (no origin: a person made it).
  if (s && s.kind === 'human' && s.reversal) return { origin: null, actionId: s.reversal.actionId };
  if (!s || s.kind !== 'agent') return { origin: null, actionId: null };
  return { origin: s.origin, actionId: s.actionId };
}

export const AGENT_NOT_ALLOWED = 'AGENT_NOT_ALLOWED';

/** 403 AGENT_NOT_ALLOWED: a Q-332 power an AI connection never has. */
export function agentNotAllowed(): AppError {
  return AppError.forbidden('An AI connection cannot do this. Ask a person with Admin rights.', AGENT_NOT_ALLOWED);
}

/** Router or route guard: refuses agent principals (403 AGENT_NOT_ALLOWED). Mount after authenticate. */
export function refuseAgentPrincipal(req: Request, _res: Response, next: NextFunction): void {
  if (isAgentPrincipal(req)) throw agentNotAllowed();
  next();
}
