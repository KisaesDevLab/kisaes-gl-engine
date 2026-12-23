// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// GET /api/v1/users/me/mcp-connection: what the signed-in person needs to
// connect an AI assistant to /mcp. Server only, as /mcp is. The apps they
// connected are GET and DELETE /oauth/apps (oauth.routes.ts).

import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireSessionAuth } from '../middleware/auth.js';
import { describe } from '../middleware/describe.js';
import { connectionStatus } from '../mcp/connection-status.js';
import { AppError } from '../utils/errors.js';

export const mcpConnectionRouter = Router();

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  offset: z.coerce.number().int().min(0).default(0),
});

mcpConnectionRouter.get('/', authenticate, requireSessionAuth, describe({
  summary: 'What stands between the signed-in person and a working MCP connection',
  description: 'Staff only. Response {address, checks: [{code, severity: blocks | practice | check}], clients: [{id, name, role, reachable, '
    + 'reason, practice, practiceReason}], total, limit, offset}. Holds no token. 403 for a client (portal) user and for a super admin '
    + 'acting as someone else.',
  query: querySchema,
}), async (req, res) => {
  if (req.userType === 'client') throw AppError.forbidden('This page is for staff', 'STAFF_ONLY');
  if (req.impersonating) throw AppError.forbidden('Sign in as yourself to see or change your own connections', 'IMPERSONATING');
  res.json(await connectionStatus(req.userId, querySchema.parse(req.query)));
});
