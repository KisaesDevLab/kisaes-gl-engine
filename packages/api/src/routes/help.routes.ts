// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Live Help, the client side (Build Plans/LIVE_HELP_PLAN.md). A user of a
// client company asks its firm for help. Mount at /api/v1/help. The firm
// side (queue, join, log, settings) is under /api/v1/firms/:firmId/help.

import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { createHelpRequestSchema, helpCallbackSchema } from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { getRateLimitStore } from '../utils/rate-limit-store.js';
import * as help from '../services/live-help/help.service.js';

/** A help request id from the path; anything else is a 400, not a database error. */
const requestIdOf = (v: unknown): string => z.string().uuid().parse(v);

export const helpRouter = Router();
helpRouter.use(authenticate);

const askLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 10,
  keyGenerator: (req) => `help-ask:${req.userId ?? req.ip}`,
  store: getRateLimitStore('help-ask'),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many help requests. Try again later.' } },
});

// Whether to show Get help, and this user's latest request (polled).
helpRouter.get('/state', async (req, res) => {
  res.json(await help.clientState(req.userId, req.tenantId));
});

helpRouter.post('/requests', askLimiter, validate(createHelpRequestSchema), async (req, res) => {
  const request = await help.createRequest(req.userId, req.tenantId, req.body, {
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  res.status(201).json({ request });
});

helpRouter.post('/requests/:id/stop', async (req, res) => {
  res.json(await help.clientStop(req.userId, requestIdOf(req.params['id'])));
});

helpRouter.post('/requests/:id/ticket', async (req, res) => {
  res.json({ ticket: await help.clientTicket(req.userId, requestIdOf(req.params['id'])) });
});

helpRouter.post('/requests/:id/callback', validate(helpCallbackSchema), async (req, res) => {
  res.json({ request: await help.leaveCallback(req.userId, requestIdOf(req.params['id']), req.body.note) });
});
