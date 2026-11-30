// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * A11 security review 2 (M7): a job queued inside an agent request runs as
 * that agent. `withPrincipal(queue)` wraps any backend: `enqueue` copies the
 * current principal (kind, user, audit origin, action id; never the request's
 * step / supersede / reversal bookkeeping) into the job data under
 * PRINCIPAL_KEY, and `work` runs each handler inside `runWithPrincipal`, so
 * the audit origin and every agent check (isAgentPrincipal) hold in the job
 * as in the request. A job queued by a person (no principal) carries
 * nothing: its data is byte-identical to before (the server appliance's
 * BullMQ jobs are unchanged).
 */

import { capturePrincipal, runWithPrincipal, type PrincipalContext } from '../services/principal-context.js';
import type { JobHandler, JobQueue } from './job-queue.js';

export const PRINCIPAL_KEY = '__clPrincipal';

export interface CarriedPrincipal {
  kind: 'human' | 'agent';
  userId: string;
  origin: string | null;
  actionId: string | null;
}

/** What a job carries of the current principal; undefined outside an agent (or superseding) request. */
export function carriedPrincipal(): CarriedPrincipal | undefined {
  const p = capturePrincipal();
  // Only an agent's jobs carry it (a person's supersede / undo request keeps the job data unchanged).
  if (!p || p.kind !== 'agent') return undefined;
  return { kind: p.kind, userId: p.userId, origin: p.origin, actionId: p.actionId };
}

function readCarried(data: unknown): CarriedPrincipal | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const c = (data as Record<string, unknown>)[PRINCIPAL_KEY] as Partial<CarriedPrincipal> | undefined;
  if (!c || (c.kind !== 'agent' && c.kind !== 'human') || typeof c.userId !== 'string') return undefined;
  return {
    kind: c.kind, userId: c.userId,
    origin: typeof c.origin === 'string' ? c.origin : null,
    actionId: typeof c.actionId === 'string' ? c.actionId : null,
  };
}

/** Runs `handler` under the principal its job data carries (none: as before). */
export function principalHandler<D>(handler: JobHandler<D>): JobHandler<D> {
  return (data, ctx) => {
    const c = readCarried(data);
    if (!c) return handler(data, ctx);
    const store: PrincipalContext = { ...c, step: null, supersede: null, reversal: null };
    return runWithPrincipal(store, () => handler(data, ctx));
  };
}

/**
 * The queue with the principal carried from enqueue to work (see the
 * header). The instance's own enqueue / work are wrapped in place (it stays
 * the backend's class); applied once.
 */
export function withPrincipal<M>(queue: JobQueue<M>): JobQueue<M> {
  const q = queue as JobQueue<M> & { clPrincipal?: true };
  if (q.clPrincipal) return queue;
  q.clPrincipal = true;
  const enqueue = queue.enqueue.bind(queue);
  const work = queue.work.bind(queue);
  q.enqueue = (name, data, opts) => {
    const c = carriedPrincipal();
    return enqueue(name, c ? { ...(data as object), [PRINCIPAL_KEY]: c } as typeof data : data, opts);
  };
  q.work = (name, handler) => work(name, principalHandler(handler));
  return queue;
}
