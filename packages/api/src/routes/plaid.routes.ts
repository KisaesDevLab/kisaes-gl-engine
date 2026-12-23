// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { AppError } from '../utils/errors.js';
import { z } from 'zod';
import {
  plaidExchangeSchema, plaidCreateAndMapSchema,
} from '@kis-books/shared';
import { authenticate } from '../middleware/auth.js';
import { requireResource } from '../middleware/permission.js';
import { validate } from '../middleware/validate.js';
import * as plaidClient from '../services/plaid-client.service.js';
import * as plaidConnection from '../services/plaid-connection.service.js';
import * as plaidMapping from '../services/plaid-mapping.service.js';
import * as plaidSync from '../services/plaid-sync.service.js';
import * as plaidWebhook from '../services/plaid-webhook.service.js';

// Local schemas for plaid routes that weren't covered in shared. Kept close
// to the route where they're used; promote to shared if the frontend starts
// type-checking against the request shape.
const assignAccountSchema = z.object({
  coaAccountId: z.string().uuid(),
  syncStartDate: z.string().optional(),
});
const remapAccountSchema = z.object({
  coaAccountId: z.string().uuid(),
});
const syncDateSchema = z.object({
  syncStartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'syncStartDate must be YYYY-MM-DD'),
});
const syncToggleSchema = z.object({
  enabled: z.boolean(),
});
const unmapCompanySchema = z.object({
  deletePendingItems: z.boolean().optional(),
});
const updateLinkTokenSchema = z.object({
  itemId: z.string().uuid(),
});

export const plaidRouter = Router();

// Every route here was `authenticate` only, with no permission gate at all —
// so a readonly-role user, or a client-type user, could unmap a bank account
// from its ledger account, remap it, toggle syncing, or delete a whole
// connection. Every neighbouring banking route has been gated for a long time
// (banking.routes.ts does exactly this), and the invite routes here grew their
// own inline role checks precisely because the router had none.
//
// requireResource maps the HTTP method to the action, so reads stay open to
// anyone with banking read and every mutation needs banking update. It needs
// nothing beyond what authenticate sets, which is why it can sit here rather
// than after companyContext.
plaidRouter.use(authenticate);
plaidRouter.use(requireResource('banking'));

// ─── Bank connection invites (staff side) ──────────────────────
//
// Email/SMS a client a tokenized public link (/connect/:token) that runs
// Plaid Link with no login. Gated on BANK_CONNECT_INVITES_V1; hidden from
// client-type users entirely; readonly staff can list but not send.
//
// bank-invite-link-v1 (owner decision 2026-12-22): when no mail server /
// text provider is set up for any channel of the invite, the three staff
// routes below (create, resend, send-repair-invite) still create or renew
// the invite and answer {channels: [], notConfigured, delivered: false,
// link}. `link` is the client's connect link, returned ONCE so the person
// inviting can pass it on by hand; it is not stored, never listed by
// GET /invites and never audited (the audit row says linkShown: true).
// It is present only in that case: when anything was delivered the answer
// carries no link. Every answer now also carries `delivered` (boolean).
// These routes sit behind requireResource('banking') (update) and
// inviteGuard, so only someone allowed to invite ever receives a link.

const createInviteSchema = z.object({
  recipientName: z.string().min(1).max(255),
  email: z.string().email().max(320).optional(),
  phone: z.string().min(7).max(30).optional(),
  companyId: z.string().uuid().optional(),
  message: z.string().max(2000).optional(),
});

const inviteGuard = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    if (req.userType === 'client') throw AppError.notFound('Feature not available');
    if (req.userRole === 'readonly' && req.method !== 'GET') {
      throw AppError.forbidden('Read-only role cannot manage bank connection invites');
    }
    const { isEnabled } = await import('../services/feature-flags.service.js');
    if (!(await isEnabled(req.tenantId, 'BANK_CONNECT_INVITES_V1'))) {
      throw AppError.notFound('Feature not available');
    }
    next();
  } catch (err) { next(err); }
};

plaidRouter.post('/invites', inviteGuard, validate(createInviteSchema), async (req, res) => {
  const bankConnectInvite = await import('../services/bank-connect-invite.service.js');
  const { baseUrlFor } = await import('../utils/base-url.js');
  const result = await bankConnectInvite.createInvite({
    tenantId: req.tenantId,
    companyId: req.body.companyId,
    createdBy: req.userId,
    recipientName: req.body.recipientName,
    email: req.body.email,
    phone: req.body.phone,
    message: req.body.message,
    baseUrl: baseUrlFor(req),
    linkIfNotDelivered: true,
  });
  res.status(201).json(result);
});

plaidRouter.get('/invites', inviteGuard, async (req, res) => {
  const bankConnectInvite = await import('../services/bank-connect-invite.service.js');
  const limit = Math.min(parseInt(String(req.query['limit'] ?? '50'), 10) || 50, 200);
  const offset = Math.max(parseInt(String(req.query['offset'] ?? '0'), 10) || 0, 0);
  const status = String(req.query['status'] ?? '');
  const kind = String(req.query['kind'] ?? '');
  const search = String(req.query['search'] ?? '').slice(0, 200);
  res.json(await bankConnectInvite.listInvites(req.tenantId, {
    limit, offset,
    ...(['open', 'connected', 'expired', 'revoked'].includes(status) ? { status: status as 'open' } : {}),
    ...(kind === 'connect' || kind === 'repair' ? { kind } : {}),
    ...(search.trim() ? { search } : {}),
  }));
});

plaidRouter.post('/invites/:id/resend', inviteGuard, async (req, res) => {
  const bankConnectInvite = await import('../services/bank-connect-invite.service.js');
  const { baseUrlFor } = await import('../utils/base-url.js');
  res.json(await bankConnectInvite.resendInvite(
    req.tenantId, req.params['id']!, req.userId, baseUrlFor(req), { linkIfNotDelivered: true },
  ));
});

plaidRouter.post('/invites/:id/revoke', inviteGuard, async (req, res) => {
  const bankConnectInvite = await import('../services/bank-connect-invite.service.js');
  await bankConnectInvite.revokeInvite(req.tenantId, req.params['id']!, req.userId);
  res.json({ revoked: true });
});

// Send the client of record a "fix your bank login" link for a broken
// item (Plaid Link update mode). Recipient defaults to whoever the item's
// original connect/repair invite went to; an explicit recipient overrides.
const sendRepairInviteSchema = z.object({
  recipientName: z.string().min(1).max(255).optional(),
  email: z.string().email().max(320).optional(),
  phone: z.string().min(7).max(30).optional(),
  message: z.string().max(2000).optional(),
});

plaidRouter.post('/items/:id/send-repair-invite', inviteGuard, validate(sendRepairInviteSchema), async (req, res) => {
  await plaidConnection.assertCanAccessItem(req.userId, req.params['id']!);
  const bankConnectInvite = await import('../services/bank-connect-invite.service.js');
  const { baseUrlFor } = await import('../utils/base-url.js');
  const result = await bankConnectInvite.createRepairInvite({
    plaidItemId: req.params['id']!,
    requestedBy: req.userId,
    recipient: req.body.email || req.body.phone
      ? { name: req.body.recipientName ?? '', email: req.body.email, phone: req.body.phone }
      : undefined,
    message: req.body.message,
    baseUrl: baseUrlFor(req),
    linkIfNotDelivered: true,
  });
  res.status(201).json(result);
});

// ─── Link Token ────────────────────────────────────────────────

plaidRouter.post('/link-token', async (req, res) => {
  const linkToken = await plaidClient.createLinkToken('system', req.userId);
  res.json({ linkToken });
});

plaidRouter.post('/link-token/update', validate(updateLinkTokenSchema), async (req, res) => {
  const linkToken = await plaidConnection.getUpdateLinkToken(req.body.itemId, req.userId);
  res.json({ linkToken });
});

// ─── Exchange & Connection (System-Scoped) ─────────────────────

plaidRouter.post('/exchange', validate(plaidExchangeSchema), async (req, res) => {
  const result = await plaidConnection.createConnection(req.userId, req.body.publicToken, {
    institutionId: req.body.institutionId,
    institutionName: req.body.institutionName,
    accounts: req.body.accounts,
    linkSessionId: req.body.linkSessionId,
    // Both of these were missing, which is why the duplicate guard had nothing
    // to scope to and the override never arrived. The tenant comes from the
    // session, never the body.
    tenantId: req.tenantId,
    forceNew: req.body.forceNew === true,
  });
  res.status(201).json(result);
});

// ─── Check Existing Institution ────────────────────────────────

plaidRouter.get('/check-institution', async (req, res) => {
  const institutionId = req.query['institutionId'] as string;
  const existing = await plaidConnection.checkExistingInstitution(institutionId);
  if (existing) {
    // Scope to the ACTIVE tenant: only report the connection as existing if
    // THIS tenant already has visible accounts on it. Otherwise the item
    // belongs to another client (same bank, different login) and must not be
    // surfaced here — the pre-connect check previously returned that other
    // tenant's accounts (unscoped getVisibleAccounts).
    const { accounts, hiddenAccountCount } = await plaidConnection.getVisibleAccounts(req.userId, existing.id, req.tenantId);
    if (accounts.length > 0) {
      res.json({ exists: true, item: { ...existing, accessTokenEncrypted: undefined }, accounts, hiddenAccountCount });
      return;
    }
  }
  res.json({ exists: false });
});

// ─── Items (Filtered by User Visibility) ──────────────────────

plaidRouter.get('/items', async (req, res) => {
  // Scope to the active client (tenant) so a workspace's Bank Connections
  // screen shows only its own Plaid items, not every client the user can reach.
  const items = await plaidConnection.getItemsForUser(req.userId, req.tenantId);
  res.json({ items });
});

plaidRouter.get('/items/:id', async (req, res) => {
  const item = await plaidConnection.getItemDetail(req.userId, req.params['id']!);
  res.json(item);
});

// ─── Tier 1: Unmap Company ─────────────────────────────────────

plaidRouter.post('/items/:id/unmap-company', validate(unmapCompanySchema), async (req, res) => {
  // Visibility gate: the caller must already have a relationship to
  // this item (creator, super admin, or mapped into one of its
  // accounts in a tenant they can access). Without this, any
  // authenticated user could probe /items/:id/unmap-company with
  // random UUIDs.
  await plaidConnection.assertCanAccessItem(req.userId, req.params['id']!);
  await plaidConnection.unmapCompany(req.params['id']!, req.tenantId, req.body.deletePendingItems ?? false, req.userId);
  res.json({ unmapped: true });
});

// ─── Tier 2: Delete Connection ─────────────────────────────────

plaidRouter.delete('/items/:id', async (req, res) => {
  // `deleteConnection` already enforces creator / super-admin / admin-of-all-tenants
  // permission internally; we still pre-check here so random-UUID probes
  // can't distinguish "doesn't exist" from "exists but not yours".
  await plaidConnection.assertCanAccessItem(req.userId, req.params['id']!);
  // `deletePendingItems` comes from the query string to avoid relying
  // on DELETE request bodies (many clients strip them).
  const deletePending =
    req.query['deletePendingItems'] === 'true' || req.body?.deletePendingItems === true;
  await plaidConnection.deleteConnection(req.params['id']!, deletePending, req.userId);
  res.json({ removed: true });
});

// ─── Account Mapping (Two-Step) ────────────────────────────────

plaidRouter.post('/accounts/:id/assign', validate(assignAccountSchema), async (req, res) => {
  // Tenant comes from the JWT only (CLAUDE.md §17 — never trust
  // client-supplied tenant_id). The previous version of this route
  // accepted `req.body.tenantId` and let a user assign a Plaid
  // account into any tenant whose COA account UUID they knew.
  const mapping = await plaidMapping.assignAccountToCompany(
    req.params['id']!, req.tenantId, req.body.coaAccountId,
    req.body.syncStartDate || null, req.userId,
  );
  res.status(201).json(mapping);
});

plaidRouter.post('/accounts/:id/unmap', async (req, res) => {
  await plaidMapping.unmapAccount(req.params['id']!, req.tenantId);
  res.json({ unmapped: true });
});

plaidRouter.put('/accounts/:id/remap', validate(remapAccountSchema), async (req, res) => {
  const mapping = await plaidMapping.remapAccount(req.params['id']!, req.tenantId, req.body.coaAccountId, req.userId);
  res.json(mapping);
});

plaidRouter.put('/accounts/:id/sync-date', validate(syncDateSchema), async (req, res) => {
  await plaidMapping.updateSyncStartDate(req.params['id']!, req.tenantId, req.body.syncStartDate);
  res.json({ updated: true });
});

plaidRouter.put('/accounts/:id/sync-toggle', validate(syncToggleSchema), async (req, res) => {
  await plaidMapping.toggleSync(req.params['id']!, req.tenantId, req.body.enabled);
  res.json({ updated: true });
});

plaidRouter.get('/accounts/:id/suggestions', async (req, res) => {
  const suggestions = await plaidMapping.autoSuggestMapping(req.tenantId, req.params['id']!, req.userId);
  res.json({ suggestions });
});

plaidRouter.post('/accounts/:id/create-and-map', validate(
  plaidCreateAndMapSchema.extend({ syncStartDate: z.string().optional() }),
), async (req, res) => {
  const account = await plaidMapping.createAndMapAccount(
    req.tenantId, req.params['id']!, req.body, req.body.syncStartDate || null, req.userId,
  );
  res.status(201).json(account);
});

// ─── Sync ──────────────────────────────────────────────────────

plaidRouter.post('/items/:id/sync', async (req, res) => {
  await plaidConnection.assertCanAccessItem(req.userId, req.params['id']!);
  // Manual sync = a human asking "check the bank NOW" — request an
  // on-demand Plaid refresh first. (The scheduler and webhook paths
  // call syncItem directly and stay cursor-only: refresh bills per
  // call on some plans.)
  const result = await plaidSync.syncItem(req.params['id']!, { refresh: true });
  res.json(result);
});

// Full re-import — reset the Plaid cursor and replay all available
// history. Needed after deleting transactions/feed items locally, since
// a normal sync won't re-fetch already-delivered transactions.
plaidRouter.post('/items/:id/resync', async (req, res) => {
  await plaidConnection.assertCanAccessItem(req.userId, req.params['id']!);
  const result = await plaidSync.resetAndResyncItem(req.params['id']!, req.tenantId, { refresh: true });
  res.json(result);
});

plaidRouter.get('/items/:id/sync-history', async (req, res) => {
  await plaidConnection.assertCanAccessItem(req.userId, req.params['id']!);
  const { db } = await import('../db/index.js');
  const { plaidItems } = await import('../db/schema/index.js');
  const { eq } = await import('drizzle-orm');
  const item = await db.query.plaidItems.findFirst({ where: eq(plaidItems.id, req.params['id']!) });
  if (!item) { res.status(404).json({ error: { message: 'Not found' } }); return; }

  res.json({
    lastSyncAt: item.lastSyncAt,
    lastSyncStatus: item.lastSyncStatus,
    lastSyncError: item.lastSyncError,
    initialUpdateComplete: item.initialUpdateComplete,
    historicalUpdateComplete: item.historicalUpdateComplete,
  });
});

// ─── Activity Log ──────────────────────────────────────────────

plaidRouter.get('/items/:id/activity', async (req, res) => {
  await plaidConnection.assertCanAccessItem(req.userId, req.params['id']!);
  const { db } = await import('../db/index.js');
  const { plaidItemActivity } = await import('../db/schema/index.js');
  const { eq, or, and, isNull, desc } = await import('drizzle-orm');

  const logs = await db.select().from(plaidItemActivity)
    .where(and(
      eq(plaidItemActivity.plaidItemId, req.params['id']!),
      or(eq(plaidItemActivity.tenantId, req.tenantId), isNull(plaidItemActivity.tenantId)),
    ))
    .orderBy(desc(plaidItemActivity.createdAt))
    .limit(50);

  res.json({ activity: logs });
});

// The webhook lives on its own router (plaidWebhookRouter below) so it
// can be mounted BEFORE express.json() and receive the raw request
// body. Plaid's JWS signature is computed over the exact bytes Plaid
// sent; re-serialising a parsed body (the old `JSON.stringify(req.body)`
// path) produces different bytes and verification fails deterministically.
