// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router } from 'express';
import { z } from 'zod';
import { coaTemplateAccountSchema } from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { describe } from '../middleware/describe.js';
import { getPublicBySlug } from '../services/coa-templates.service.js';

/**
 * GET /api/v1/coa-templates/:slug (coa-template-read-v1): one template's
 * accounts for any signed-in user, so a client can preview or pick from the
 * chart a business type would seed. Super-admin CRUD stays under
 * /admin/coa-templates.
 *
 * authenticate is per route, not router.use: app.ts mounts this router after
 * the public GET /coa-templates/options, and a router-wide guard would also
 * catch any later public path under the same prefix.
 */
export const coaTemplatesRouter = Router();

coaTemplatesRouter.get('/:slug', authenticate, describe({
  summary: 'Read one chart-of-accounts template',
  description: 'Response {slug, label, accounts: [{accountNumber, name, accountType, detailType, isSystem, systemTag}]}: '
    + 'the accounts the business type would seed. Any signed-in user; no company data is read. '
    + '404 for an unknown or hidden template (hidden ones are also left out of /coa-templates/options).',
  params: z.object({ slug: z.string().min(1).max(100) }),
  response: z.object({
    slug: z.string(),
    label: z.string(),
    accounts: z.array(coaTemplateAccountSchema),
  }),
}), async (req, res) => {
  res.json(await getPublicBySlug(req.params['slug']!));
});
