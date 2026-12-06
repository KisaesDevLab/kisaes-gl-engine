// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { Request, Response, NextFunction } from 'express';
import type { ZodSchema } from 'zod';
import { attachOpenApiMeta } from './describe.js';
import { AppError } from '../utils/errors.js';
import { parseEditBody } from '../services/stored-subcent.js';

/** Fields middleware takes out of the body itself (stale stamps), never unknown. */
const MIDDLEWARE_FIELDS = new Set(['expectedUpdatedAt', 'stamps', 'closingPassword']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * A11 review (B1): the top-level body fields the schema would drop. A plain
 * z.object strips unknown keys; for most callers that is harmless, but a
 * request bound to an MCP change (an agent's step, its compensation, or a
 * person's undo with X-CL-Action) must apply exactly what was accepted, so a
 * dropped field is refused rather than ignored.
 */
export function droppedFields(raw: unknown, parsed: unknown): string[] {
  if (!isPlainObject(raw) || !isPlainObject(parsed)) return [];
  return Object.keys(raw).filter((k) => !(k in parsed) && !MIDDLEWARE_FIELDS.has(k));
}

/** Whether the request is bound to an MCP change (see droppedFields). */
function mcpBound(req: Request): boolean {
  return req.mcpStep !== undefined || req.mcpReversal !== undefined;
}

/**
 * `opts.edit`: the route edits a stored document through a service that ends
 * in ledger.updateTransaction, so in server mode a sub-cent amount that is
 * already stored may come back unchanged (services/stored-subcent.ts).
 */
export function validate(schema: ZodSchema, opts: { edit?: boolean } = {}) {
  // The attached metadata is read only by the OpenAPI export; request
  // handling is unchanged for requests not bound to an MCP change.
  return attachOpenApiMeta(
    (req: Request, _res: Response, next: NextFunction) => {
      const raw: unknown = req.body;
      const parsed: unknown = opts.edit ? parseEditBody(schema, raw) : schema.parse(raw);
      if (mcpBound(req)) {
        const dropped = droppedFields(raw, parsed);
        if (dropped.length > 0) {
          throw AppError.badRequest('This request has fields this route does not take.', 'VALIDATION_ERROR',
            { reason: 'unknown_fields', fields: dropped.slice(0, 20) });
        }
      }
      req.body = parsed;
      next();
    },
    { body: schema },
  );
}
