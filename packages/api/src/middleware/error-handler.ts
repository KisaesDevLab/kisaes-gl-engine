// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import multer from 'multer';
import { AMOUNT_SUBCENT } from '@kis-books/shared';
import { AppError } from '../utils/errors.js';
import { isDesktop } from '../desktop/profile.js';
import { errorSummaryForLog } from '../utils/log-safe.js';
import { OfflineUnavailableError } from '../utils/offline.js';
import { isRetryable, retryErrorUnscoped } from '../utils/deadlock.js';
import { DB_BUSY_RETRY_AFTER_SECONDS, dbBusyError, isPoolTimeout } from '../db/pool-timeout.js';

// Body-parser throws a custom error with `.type === 'entity.too.large'`
// when a request exceeds express.json()'s `limit`. Without this case
// the handler fell through to the generic 500, so clients couldn't
// distinguish a misbehaving server from an oversize request.
interface BodyParserError extends Error {
  type?: string;
  status?: number;
  statusCode?: number;
}

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        message: err.message,
        code: err.code,
        // OFFLINE_UNAVAILABLE (503) names the online feature that could
        // not run (e.g. `ai:anthropic`, `smtp`) so a client can word it.
        ...(err instanceof OfflineUnavailableError ? { feature: err.feature } : {}),
        // Only included when the thrower attached context. Enables
        // clients to read structured payloads (e.g., tag-usage counts
        // on a TAG_IN_USE 409) without parsing the message string.
        ...(err.details ? { details: err.details } : {}),
      },
    });
    return;
  }

  const bpErr = err as BodyParserError;
  if (bpErr.type === 'entity.too.large') {
    res.status(413).json({
      error: { message: 'Request body exceeds the size limit.', code: 'PAYLOAD_TOO_LARGE' },
    });
    return;
  }
  if (bpErr.type === 'entity.parse.failed') {
    // The MCP endpoint speaks JSON-RPC: its clients read a parse error in
    // that shape (-32700), not the REST one.
    if (_req.path === '/mcp') {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: the request body is not valid JSON' } });
      return;
    }
    res.status(400).json({
      error: { message: 'Request body could not be parsed as JSON.', code: 'INVALID_JSON' },
    });
    return;
  }

  // Multer upload errors (file too large, unexpected field, …) are client
  // errors, not server faults — previously they fell through to a 500.
  if (err instanceof multer.MulterError) {
    res.status(400).json({
      error: {
        message: err.code === 'LIMIT_FILE_SIZE' ? 'Uploaded file exceeds the size limit.' : err.message,
        code: `UPLOAD_${err.code}`,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    // Surface the first field-level error so the client can show something
    // useful instead of a generic "Validation error". The full list of
    // issues is still available under `details`.
    const first = err.errors[0];
    const fieldPath = first?.path?.length ? first.path.join('.') : null;
    const message = first
      ? (fieldPath ? `${fieldPath}: ${first.message}` : first.message)
      : 'Validation error';
    // Whole cents (U-303): a posted amount with a non-zero third or fourth
    // decimal is 400 AMOUNT_SUBCENT naming the field, the same code and shape
    // as the posting choke point (ledger.service assertWholeCents).
    const subCent = err.errors.find((i) => i.code === 'custom' && (i as { params?: { code?: string } }).params?.code === AMOUNT_SUBCENT);
    if (subCent) {
      const field = subCent.path.join('.');
      res.status(400).json({
        error: { message: field ? `${field}: ${subCent.message}` : subCent.message, code: AMOUNT_SUBCENT, details: { field, issues: err.errors } },
      });
      return;
    }
    res.status(400).json({
      error: {
        message,
        code: 'VALIDATION_ERROR',
        details: err.errors,
      },
    });
    return;
  }

  // No main-pool connection came free within DB_CONNECT_TIMEOUT_MS (U-345b):
  // the engine is overloaded, not broken. 503 so a client backs off and
  // resends; a stored Idempotency-Key replays.
  if (isPoolTimeout(err)) {
    const busy = dbBusyError();
    res.status(busy.statusCode).set('Retry-After', String(DB_BUSY_RETRY_AFTER_SECONDS))
      .json({ error: { message: busy.message, code: busy.code } });
    return;
  }

  // A deadlock, serialization failure or lock timeout (U-157) rolled back the
  // database transaction it hit. Here, outside any one route, that is all we
  // know: a request that commits in several steps may have saved an earlier
  // one, so the message doesn't promise that nothing was saved (routers whose
  // write is one transaction answer deadlockAsRetry's message first). The
  // client resends under the same Idempotency-Key; a stored key replays.
  if (isRetryable(err)) {
    const retry = retryErrorUnscoped();
    res.status(retry.statusCode).json({ error: { message: retry.message, code: retry.code } });
    return;
  }

  // Desktop: name, code, short message and stack frames only. The full
  // object would print drizzle's `params:` and pg's `detail`, i.e. amounts,
  // names and memo text, into the owner's log file. The server keeps the
  // full dump for its operators.
  if (isDesktop()) console.error(`Unhandled error: ${errorSummaryForLog(err)}`);
  else console.error('Unhandled error:', err);
  res.status(500).json({
    error: {
      message: 'Internal server error',
      code: 'INTERNAL_ERROR',
    },
  });
}
