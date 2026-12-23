// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// What went wrong in an MCP call, in words the caller may see. Used by the
// dispatcher (server.ts) and, per client, by across-clients.ts.

import { ZodError } from 'zod';
import { AppError } from '../utils/errors.js';
import { McpToolError } from './registry.js';

export interface Failure {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

const STATUS_CODES: Record<number, string> = {
  400: 'BAD_REQUEST', 401: 'AUTH_REQUIRED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 423: 'PERIOD_LOCKED', 429: 'RATE_LIMITED',
};

/** What went wrong, in words the caller may see. Anything unexpected is logged and reported without detail. */
export function describeFailure(err: unknown): Failure {
  if (err instanceof McpToolError) return { code: err.code, message: err.message, details: err.details };
  if (err instanceof AppError) {
    return { code: err.code || STATUS_CODES[err.statusCode] || 'ERROR', message: err.message, details: err.details };
  }
  if (err instanceof ZodError) {
    const issues = err.issues.slice(0, 10).map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`);
    return { code: 'INVALID_PARAMS', message: issues.join('; ') };
  }
  // Older call sites signal with "CODE: message" (checkScope, services).
  const message = err instanceof Error ? err.message : '';
  const prefixed = /^([A-Z][A-Z0-9_]+): (.+)$/s.exec(message);
  if (prefixed) return { code: prefixed[1]!, message: prefixed[2]! };
  console.error('[MCP] unexpected error', err);
  return { code: 'INTERNAL_ERROR', message: 'Something went wrong on the server. Nothing was changed by this call unless an earlier result says so.' };
}
