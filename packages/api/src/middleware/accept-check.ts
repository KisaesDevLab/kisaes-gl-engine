// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// MCP accept guards that read the step (mcp-accept-guard-v2). Some routes
// decide who may make a request from its body or the stored row (the kind of
// a document draft, the tier of a bank rule), so no single resource tag
// states their rule. Such a guard carries an `acceptCheck` too: the same
// rule, computed for a person (the accepter's request) against a stored
// proposal step (method, path, path params, the hash-checked JSON body).
// services/mcp-store.service.ts assertTargetPermissions runs it at accept,
// reject, claim and stop. It answers false when the step does not decide the
// rule (fail closed); a person never passes where the route would refuse
// them.

import type { Request, RequestHandler } from 'express';

/** One proposal step as an accept guard sees it. */
export interface AcceptStep {
  method: string;
  /** The stored path, `{step:N}` placeholders kept. */
  path: string;
  /** Path params of the matched route (a placeholder reads as the all-zero uuid). */
  params: Record<string, string>;
  /** The parsed JSON body; undefined for no body. */
  body: unknown;
  /** False when a body was stored but is not JSON: a body-reading check must refuse. */
  bodyOk: boolean;
  /** Every step of the action, for a `{step:N}` reference to an earlier create. */
  steps: ReadonlyArray<{ method: string; template: string; body: string | null }>;
}

export type AcceptCheck = (req: Request, step: AcceptStep) => Promise<boolean>;

/** `handler` tagged with its accept rule (read by the MCP accept check; no runtime effect). */
export function withAcceptCheck<H extends RequestHandler>(handler: H, acceptCheck: AcceptCheck): H & { acceptCheck: AcceptCheck } {
  return Object.assign(handler, { acceptCheck });
}

/** The body as an object, or null (absent, not JSON, or not an object). */
export function bodyObject(step: AcceptStep): Record<string, unknown> | null {
  if (!step.bodyOk || !step.body || typeof step.body !== 'object' || Array.isArray(step.body)) return null;
  return step.body as Record<string, unknown>;
}

/**
 * The body of the earlier step a `{step:N}` path refers to, when that step's
 * allow-list pattern is `pattern` (a create of the same record, e.g.
 * 'POST /api/v1/document-drafts'); null otherwise.
 */
export function referencedCreateBody(step: AcceptStep, pattern: string): Record<string, unknown> | null {
  const m = /\{step:(\d+)\}/.exec(step.path);
  if (!m) return null;
  const ref = step.steps[Number(m[1])];
  if (!ref || ref.template !== pattern || ref.body === null) return null;
  try {
    const v: unknown = JSON.parse(ref.body);
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** True when the step's path names an earlier step's record (`{step:N}`). */
export function isStepRef(step: AcceptStep): boolean {
  return /\{step:\d+\}/.test(step.path);
}
