// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Peer screen share REST surface. Everything except the WS gateway.
//
// Feature-off posture (2.8): every route 404s — indistinguishable from the
// feature not existing — so disabled tenants cannot fingerprint it.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { authenticate, requireSuperAdmin } from '../middleware/auth.js';
import { auditLog } from '../middleware/audit.js';
import { hasTenantOwnerPower } from '../middleware/firm-capabilities.js';
import { validate } from '../middleware/validate.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import * as shareService from '../services/share/share.service.js';
import { db } from '../db/index.js';
import { users } from '../db/schema/index.js';
import { eq } from 'drizzle-orm';
import { neutralizeCsvFormula } from '../services/export.service.js';

export const shareRouter = Router();

// The code-and-approve share (start a session, join by code, approve,
// eject, extend, the capabilities probe) was removed on 2026-12-19: Live Help (/api/v1/help and
// /api/v1/firms/:firmId/help) creates and joins every session now.

// ── Admin (Phase 12.4–12.6, 13.8; tenant owners only) ──────────────────────

// Owner parity on the ACTIVE tenant: the tenant owner (req.userRole, i.e.
// the effective role on this tenant), a super admin, or a firm member with
// the `screen_share_admin` access right. Client users and everyone else get
// a 404 so the surface stays invisible.
async function requireTenantOwner(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (req.userType !== 'staff') {
    next(AppError.notFound('Not found'));
    return;
  }
  if (!(await hasTenantOwnerPower(req, 'screen_share_admin'))) {
    next(AppError.notFound('Not found'));
    return;
  }
  next();
}

function csvEscape(v: unknown): string {
  const s = neutralizeCsvFormula(v == null ? '' : String(v));
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

shareRouter.get('/admin/sessions', authenticate, requireGloballyEnabled, requireTenantOwner, async (req, res) => {
  const from = req.query['from'] ? new Date(String(req.query['from'])) : undefined;
  const to = req.query['to'] ? new Date(String(req.query['to'])) : undefined;
  const crossFirmOnly = req.query['crossFirm'] === '1';
  const rows = await shareService.listTenantSessions(req.tenantId, {
    from: from && !Number.isNaN(from.getTime()) ? from : undefined,
    to: to && !Number.isNaN(to.getTime()) ? to : undefined,
    crossFirmOnly,
    limit: req.query['limit'] ? Number(req.query['limit']) : undefined,
    offset: req.query['offset'] ? Number(req.query['offset']) : undefined,
  });
  if (req.query['format'] === 'csv') {
    const header = 'session_id,created_at,ended_at,ended_reason,status,sharer,entity_context,viewer,viewer_firm,cross_firm,scope_warning_shown,viewer_status,requested_at,approved_at,viewer_ended_at';
    const lines: string[] = [header];
    for (const r of rows) {
      if (r.participants.length === 0) {
        lines.push([r.session.id, r.session.createdAt?.toISOString(), r.session.endedAt?.toISOString() ?? '', r.session.endedReason ?? '', r.session.status, r.sharerName, r.session.entityContext ?? '', '', '', '', '', '', '', '', ''].map(csvEscape).join(','));
      }
      for (const p of r.participants) {
        lines.push(
          [
            r.session.id,
            r.session.createdAt?.toISOString(),
            r.session.endedAt?.toISOString() ?? '',
            r.session.endedReason ?? '',
            r.session.status,
            r.sharerName,
            r.session.entityContext ?? '',
            p.viewerName,
            p.viewerFirmName,
            p.isCrossFirm ? 'yes' : 'no',
            p.scopeWarningShown ? 'yes' : 'no',
            p.status,
            p.requestedAt.toISOString(),
            p.approvedAt?.toISOString() ?? '',
            p.endedAt?.toISOString() ?? '',
          ].map(csvEscape).join(','),
        );
      }
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="share-sessions.csv"');
    res.send(lines.join('\n'));
    return;
  }
  res.json({ sessions: rows });
});

// Operational metrics (12.7) — aggregates only, no content (none exists).
shareRouter.get('/admin/metrics', authenticate, requireGloballyEnabled, requireTenantOwner, async (req, res) => {
  const { db: database } = await import('../db/index.js');
  const { sql } = await import('drizzle-orm');
  const [row] = (await database.execute(sql`
    SELECT
      count(*)::int AS sessions_total,
      count(*) FILTER (WHERE s.status IN ('pending','active'))::int AS sessions_live,
      count(*) FILTER (WHERE s.ended_reason IN ('expired','idle_timeout','byte_cap','sharer_disconnected','kill_switch','user_disabled'))::int AS abnormal_terminations,
      COALESCE(sum(s.bytes_relayed),0)::bigint AS bytes_relayed,
      COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (s.ended_at - s.created_at))) FILTER (WHERE s.ended_at IS NOT NULL), 0) AS median_duration_s,
      COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (s.ended_at - s.created_at))) FILTER (WHERE s.ended_at IS NOT NULL), 0) AS p95_duration_s,
      (SELECT count(*)::int FROM share_session_participants p JOIN share_sessions s2 ON s2.id = p.session_id WHERE s2.tenant_id = ${req.tenantId} AND p.status = 'approved') AS approvals,
      (SELECT count(*)::int FROM share_session_participants p JOIN share_sessions s2 ON s2.id = p.session_id WHERE s2.tenant_id = ${req.tenantId} AND p.status = 'denied') AS denials,
      (SELECT count(*)::int FROM share_session_participants p JOIN share_sessions s2 ON s2.id = p.session_id WHERE s2.tenant_id = ${req.tenantId} AND p.status = 'lapsed') AS lapses,
      (SELECT count(*)::int FROM share_session_participants p JOIN share_sessions s2 ON s2.id = p.session_id WHERE s2.tenant_id = ${req.tenantId} AND p.status = 'ejected') AS ejections,
      (SELECT count(*)::int FROM share_session_participants p JOIN share_sessions s2 ON s2.id = p.session_id WHERE s2.tenant_id = ${req.tenantId} AND p.is_cross_firm) AS cross_firm_participants
    FROM share_sessions s
    WHERE s.tenant_id = ${req.tenantId}
  `)).rows as Array<Record<string, unknown>>;
  res.json({ metrics: row ?? {} });
});

shareRouter.post('/admin/sessions/:sessionId/end', authenticate, requireGloballyEnabled, requireTenantOwner, async (req, res) => {
  await shareService.adminEndSession(String(req.params['sessionId']), req.userId, req.tenantId);
  res.json({ ended: true });
});

const tenantSettingsSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  allowInboundCrossFirm: z.boolean().optional(),
});

// Settings are readable/writable even when the tenant has turned the feature
// off — otherwise a disabling admin could never re-enable it. Still requires
// the GLOBAL flag (env + kill switch), since 2.8 only demands that disabled
// TENANTS cannot fingerprint the feature.
async function requireGloballyEnabled(_req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (!env.SHARE_ENABLED || (await shareService.isKillSwitchOn())) {
    next(AppError.notFound('Not found'));
    return;
  }
  next();
}

shareRouter.get('/admin/settings', authenticate, requireGloballyEnabled, requireTenantOwner, async (req, res) => {
  res.json(await shareService.getTenantShareSettings(req.tenantId));
});

shareRouter.put('/admin/settings', authenticate, requireGloballyEnabled, requireTenantOwner, validate(tenantSettingsSchema), async (req, res) => {
  await shareService.setTenantShareSettings(req.tenantId, req.body);
  res.json(await shareService.getTenantShareSettings(req.tenantId));
});

const userOverrideSchema = z.object({
  shareAllowed: z.boolean().nullable(),
});

shareRouter.put('/admin/users/:userId/share-allowed', authenticate, requireGloballyEnabled, requireTenantOwner, validate(userOverrideSchema), async (req, res) => {
  const target = await db.query.users.findFirst({ where: eq(users.id, String(req.params['userId'])) });
  if (!target || target.tenantId !== req.tenantId) throw AppError.notFound('User not found');
  await shareService.setUserShareAllowed(target.id, req.body.shareAllowed, req.userId);
  res.json({ userId: target.id, shareAllowed: req.body.shareAllowed });
});

// The installation kill switch (super admin). On, it ends every share and Live
// Help session at once and refuses new ones until turned off. It needs only the
// env switch, so it can always be turned back off.
const killSwitchSchema = z.object({ on: z.boolean() });

shareRouter.get('/admin/kill-switch', authenticate, requireSuperAdmin, async (_req, res) => {
  res.json({ shareEnabled: env.SHARE_ENABLED, on: await shareService.isKillSwitchOn() });
});

shareRouter.put('/admin/kill-switch', authenticate, requireSuperAdmin, validate(killSwitchSchema), async (req, res) => {
  if (!env.SHARE_ENABLED) throw AppError.badRequest('Screen sharing is off on this server (SHARE_ENABLED).');
  const before = await shareService.isKillSwitchOn();
  await shareService.setKillSwitch(req.body.on);
  await auditLog(req.tenantId, 'update', 'share_kill_switch', 'share_kill_switch', { on: before }, { on: req.body.on }, req.userId);
  res.json({ shareEnabled: env.SHARE_ENABLED, on: req.body.on });
});
