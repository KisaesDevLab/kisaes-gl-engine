// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { eq, and, sql, asc, inArray, isNull } from 'drizzle-orm';
import type { RegisterInput, LoginInput, AuthTokens, JwtPayload } from '@kis-books/shared';
import { entityTypes } from '@kis-books/shared';
import { db, type DbOrTx } from '../db/index.js';
import { apiKeys, tenants, users, sessions, userTenantAccess, companies, passwordResetTokens } from '../db/schema/index.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { createCompanyForTenant } from './company.service.js';
import { seedFromTemplate } from './accounts.service.js';
import { seedEquityRolesBestEffort } from './equity-roles.service.js';
import { seedUnappliedReceiptsBestEffort } from './system-accounts.service.js';
import * as systemEmail from './system-email.service.js';
import { recordStaffEmail } from './staff-email-audit.service.js';
import { checkPasswordBreached } from '../utils/hibp.js';
import { seedDefaultsForNewTenant as seedFeatureFlags } from './feature-flags.service.js';
import { assignTenantToApplianceFirm, resolveFirmForNewClient } from './firm-provisioning.service.js';
import * as tenantFirmAssignmentService from './tenant-firm-assignment.service.js';
import { isDesktop } from '../desktop/profile.js';
import {
  assertMayChangeRights, assertSessionLiveInTx, endSessionsInTx, lockCheckedPassword, lockUserForSession, lockUserRow, noEmailedLinks, passwordChangedInTx, passwordFingerprint, whilePasswordIs,
} from '../desktop/main-admin-account.js';
import { currentLanContext } from '../desktop/lan-context.js';
import type { ActingSession } from '../desktop/live-session.js';
import { assertMaintenanceAllowsChain, assertMaintenanceAllowsUser, holdChain, followHoldInTx, forgetMaintenanceCache } from '../desktop/maintenance.js';
import { assertNotWorkspace, auditTenantsForUser, requireWorkspaceTenantId } from '../desktop/workspace.js';
import { assertTenantNotFenced } from './tenant-portability/tenant-fence.js';
import { clearAccessCache } from './access-cache.js';

// Cap per CLOUDFLARE_TUNNEL_PLAN Phase 3: env.MAX_SESSIONS_PER_USER (default
// 3) concurrent sessions per user. Oldest refresh token is revoked when the
// limit is exceeded — prevents an attacker who grabs one refresh token from
// holding it indefinitely after the user logs in elsewhere. The desktop LAN
// host sets 6 (U-290).

/**
 * U-290: a session belongs to the device it was created from (NULL: the host
 * app, the server, desktop without LAN). Any other caller is refused.
 */
function assertSessionDevice(sessionDevice: string | null | undefined): void {
  if ((sessionDevice ?? null) !== (currentLanContext()?.device ?? null)) {
    throw AppError.unauthorized('This sign-in belongs to another computer. Sign in again.', 'SESSION_DEVICE_MISMATCH');
  }
}

// Email is used as the unique-identifier primary key for a user. Case
// variations would otherwise create separate accounts (Alice@example and
// alice@example), which is both a UX pitfall and a security issue — a
// squatter could register `Victim@example.com` and prevent `victim@example.com`
// from ever being used. Normalize at every boundary.
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80)
    + '-' + crypto.randomBytes(4).toString('hex');
}

function parseExpiryToSeconds(expiry: string): number {
  const match = expiry.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 900; // default 15 minutes
  const value = parseInt(match[1]!, 10);
  const unit = match[2]!;
  switch (unit) {
    case 's': return value;
    case 'm': return value * 60;
    case 'h': return value * 3600;
    case 'd': return value * 86400;
    default: return 900;
  }
}

function generateAccessToken(payload: JwtPayload): string {
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: parseExpiryToSeconds(env.JWT_ACCESS_EXPIRY) });
}

function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('hex');
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Fingerprint of the current signing secret (session-secret-generation-v1):
 * an HMAC of a fixed label keyed with JWT_SECRET, so the secret is never
 * stored. Each session row records it; a refresh under another secret is
 * refused. Read from env on every call so a changed secret takes effect.
 */
export function sessionSecretFingerprint(): string {
  return crypto.createHmac('sha256', env.JWT_SECRET).update('kis-books:session-secret-generation:v1').digest('hex');
}

/**
 * False only for a row stamped under another secret; a row from before
 * migration 0304 (NULL) passes. Compared in constant time.
 */
function sessionFromCurrentSecret(secretFp: string | null | undefined): boolean {
  if (secretFp == null) return true;
  const a = Buffer.from(secretFp, 'utf8');
  const b = Buffer.from(sessionSecretFingerprint(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Mint a fresh access+refresh pair for an already-authenticated user and
 * persist the refresh-token session, enforcing MAX_SESSIONS_PER_USER.
 *
 * This is the single entry point every non-password login path (TFA,
 * magic link, passkey) must use. The session cap lives inside
 * createSession, so skipping this helper defeats the cap — the inline
 * db.insert(sessions) pattern this replaces was doing exactly that and
 * letting attackers hold indefinitely-many refresh tokens.
 *
 * Also reads JWT_ACCESS_EXPIRY from env via generateAccessToken, so
 * operators who tune the access-token lifetime only have to change it
 * in one place.
 */
export async function issueSession(payload: JwtPayload, exec: DbOrTx = db): Promise<AuthTokens> {
  const authTime = payload.auth_time ? new Date(payload.auth_time * 1000) : new Date();
  const refreshToken = generateRefreshToken();
  const sid = await createSession(payload.userId, refreshToken, { tenantId: payload.tenantId, role: payload.role, authTime }, exec);
  const accessToken = generateAccessToken({ ...payload, auth_time: Math.floor(authTime.getTime() / 1000), sid });
  return { accessToken, refreshToken };
}

/**
 * issueSession for a sign-in: on the desktop null, and no session, when the
 * password it was checked against (`checked`, its fingerprint) is no longer the
 * user's, the user is no longer active, or they were a main Admin and are none now.
 */
export async function issueSignInSession(payload: JwtPayload, checked: string | undefined): Promise<AuthTokens | null> {
  if (!isDesktop()) return issueSession(payload);
  return db.transaction(async (tx) =>
    checked !== undefined && await lockCheckedPassword(tx, payload.userId, checked, !!payload.isSuperAdmin) ? issueSession(payload, tx) : null);
}

/** Unix-seconds auth_time for a JWT, defaulting to "now" for a fresh login. */
function authTimeClaim(authTime?: Date | null): number {
  return Math.floor((authTime ?? new Date()).getTime() / 1000);
}

/**
 * Stores a refresh-token session and returns its chain id (the access
 * token's `sid`). A refresh passes the chain it continues; a sign-in starts
 * one. The LAN device of the request, if any, is bound to the row (U-290).
 */
async function createSession(
  userId: string,
  refreshToken: string,
  context?: { tenantId?: string | null; role?: string | null; authTime?: Date | null; chainId?: string },
  exec: DbOrTx = db,
): Promise<string> {
  // U-297: an agent user (an AI connection) never holds a session; every
  // sign-in and refresh path stores its session here.
  const [principal] = await exec.select({ userType: users.userType }).from(users).where(eq(users.id, userId)).limit(1);
  if (principal?.userType === 'agent') throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  const chainId = context?.chainId ?? crypto.randomUUID();
  // 7 days from now, computed as an exact 7-day offset rather than via
  // `setDate(getDate() + 7)` which is TZ-sensitive during DST transitions.
  // Using millisecond arithmetic gives a true UTC offset regardless of
  // the container's local TZ.
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await exec.insert(sessions).values({
    userId,
    refreshTokenHash: hashToken(refreshToken),
    expiresAt,
    // Persist the operating tenant/role so refresh() re-mints the access
    // token against the same context instead of the user's home tenant.
    tenantId: context?.tenantId ?? null,
    role: context?.role ?? null,
    authTime: context?.authTime ?? new Date(),
    chainId,
    deviceId: currentLanContext()?.device ?? null,
    secretFp: sessionSecretFingerprint(),
  });

  // Running the trim AFTER the insert keeps the new session the most-
  // recent row so a rapid re-login never revokes its own token. Shared
  // with switchTenant's post-transaction path so cap enforcement lives
  // in exactly one place.
  await trimOldestSessions(userId, exec);
  return chainId;
}

/** Shared tenant provisioning: tenant row + company + COA seed + feature
 *  flags. Access rows and firm membership are the caller's business —
 *  that's what distinguishes a practice client tenant from a
 *  self-service owned tenant. */
async function provisionTenant(input: { companyName: string; businessType?: string; systemAccountsOnly?: boolean; tenantId?: string; entityType?: string }): Promise<{ tenantId: string; companyId: string; tenantName: string }> {
  const [tenant] = await db.insert(tenants).values({
    // A caller-chosen id lets the caller clean up a half-provisioned tenant
    // (desktop first company); everyone else gets the column default.
    ...(input.tenantId ? { id: input.tenantId } : {}),
    name: input.companyName,
    slug: generateSlug(input.companyName),
  }).returning();
  if (!tenant) throw AppError.internal('Failed to create tenant');

  // Create company and seed COA. When systemAccountsOnly is set, seed
  // just the required system accounts (A/R, A/P, Payments Clearing, Sales
  // Tax Payable, Opening Balances, Retained Earnings, Cash) so the tenant
  // still functions, and skip the rest of the business-type template.
  // The entity type (when it is a known one) is stored with the company so
  // the equity roles below match it (U-55).
  const entityType = input.entityType && (entityTypes as readonly string[]).includes(input.entityType)
    ? input.entityType : undefined;
  await createCompanyForTenant(tenant.id, input.companyName, entityType);
  await seedFromTemplate(tenant.id, input.businessType || 'default', undefined, { systemOnly: !!input.systemAccountsOnly });
  // Owner-money accounts for the entity type (U-55); best effort.
  await seedEquityRolesBestEffort(tenant.id);
  // The cash-basis Unapplied receipts line (U-152); best effort.
  await seedUnappliedReceiptsBestEffort(tenant.id);

  // New-tenant default: Practice flags turned ON. The build plan
  // distinguishes pre-Phase-1 tenants (migration seeds disabled)
  // from freshly-created tenants (all flags on). Called after
  // tenant.id exists but before we return so the caller always
  // sees a fully-configured tenant.
  await seedFeatureFlags(tenant.id);

  // Get the company that was just created
  const company = await db.query.companies.findFirst({ where: eq(companies.tenantId, tenant.id) });

  // Seed the default JE template(s) (e.g. Monthly Payroll). Lines resolve
  // to the just-seeded chart by account NAME; any not found stay unmapped
  // for staff to pick. Best-effort — a failure here must not abort tenant
  // creation, so swallow and log.
  try {
    const { seedDefaultJeTemplatesForTenant } = await import('./je-templates.seed.js');
    await seedDefaultJeTemplatesForTenant(tenant.id, company?.id);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[auth.service] default JE template seed failed:', err instanceof Error ? err.message : err);
  }

  return { tenantId: tenant.id, companyId: company?.id || '', tenantName: tenant.name };
}

export async function createClientTenant(
  creatorUserId: string,
  input: { companyName: string; industry?: string; entityType?: string; businessType?: string; systemAccountsOnly?: boolean; firmId?: string },
  // tenantId: a caller-chosen id, so the caller can clean up (createClientTenantOrNothing).
  ctx: { isSuperAdmin: boolean; tenantId?: string },
): Promise<{ tenantId: string; companyId: string; tenantName: string; firmId: string; firmName: string }> {
  // Resolve the managing firm FIRST so a bad firmId can't orphan a tenant.
  // The creator's own firm (chooser when several; appliance firm only as
  // the super-admin fallback) — no firm membership is created as a side
  // effect any more (that was how migration 0136's cleanup became needed).
  const firm = await resolveFirmForNewClient(creatorUserId, ctx.isSuperAdmin, input.firmId);

  const provisioned = await provisionTenant({ ...input, tenantId: ctx.tenantId });
  const tenant = { id: provisioned.tenantId, name: provisioned.tenantName };

  // Give the creator access to this tenant as accountant
  await db.insert(userTenantAccess).values({
    userId: creatorUserId,
    tenantId: tenant.id,
    role: 'accountant',
  }).onConflictDoNothing();

  // Assign to the firm (firm_admin auto-access fires inside assignTenant).
  await tenantFirmAssignmentService.assignTenant(firm.id, { tenantId: tenant.id, force: false }, creatorUserId);

  return { ...provisioned, firmId: firm.id, firmName: firm.name };
}

/**
 * createClientTenant for the MCP create_client tool: one audit row, and on
 * any failure every row of the half-built client is removed again.
 * Provisioning spans services bound to the global db handle, so this is a
 * cleanup, not one transaction: a process that dies half way still leaves
 * what the app's own route would leave. The REST routes are unchanged.
 */
export async function createClientTenantOrNothing(
  creatorUserId: string,
  input: { companyName: string; entityType?: string; businessType?: string; systemAccountsOnly?: boolean; firmId?: string },
  ctx: { isSuperAdmin: boolean; via: string },
): Promise<Awaited<ReturnType<typeof createClientTenant>>> {
  const tenantId = crypto.randomUUID();
  try {
    const created = await createClientTenant(creatorUserId, input, { isSuperAdmin: ctx.isSuperAdmin, tenantId });
    if (!created.companyId) throw new Error('the new client has no company');
    await auditLog(tenantId, 'create', 'tenant', tenantId, null, {
      name: created.tenantName, companyId: created.companyId, firmId: created.firmId, entityType: input.entityType,
      businessType: input.businessType, systemAccountsOnly: !!input.systemAccountsOnly, via: ctx.via,
    }, creatorUserId);
    return created;
  } catch (err) {
    const { discardPartialTenant } = await import('./setup.service.js');
    await discardPartialTenant(tenantId);
    // discardPartialTenant only logs its own failure, so look.
    const left = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)).then((r) => r.length > 0, () => true);
    if (!left && err instanceof AppError && err.statusCode < 500) throw err;
    console.error(`[create-client] creating client tenant ${tenantId} failed (left behind: ${left})`, err);
    throw left
      ? new AppError(500, `The client could not be created completely, and the unfinished part could not be removed. Do not try again: give your administrator this number: ${tenantId}.`, 'CLIENT_INCOMPLETE')
      : new AppError(500, 'The client could not be created because something went wrong on the server. Nothing was left behind.', 'CLIENT_NOT_CREATED');
  }
}

// ─── Self-service tenant creation (non-firm users) ───────────────

export interface TenantCreationEligibility {
  /** The instance-level toggle (super-admin setting). */
  enabled: boolean;
  /** Whether THIS user may create a tenant right now. */
  allowed: boolean;
  /** Human-readable reason when !allowed. */
  reason?: string;
  /** Active 'owner' tenancies counted against the cap (home tenant included). */
  used: number;
  /** Max owned tenancies; 0 = unlimited. */
  limit: number;
}

export async function getTenantCreationEligibility(userId: string, currentRole: string): Promise<TenantCreationEligibility> {
  // Dynamic import matches the other settings readers in the auth path
  // and avoids a static cycle with the (large) admin service module.
  const { getSetting } = await import('./admin.service.js');
  const { SystemSettingsKeys } = await import('../constants/system-settings-keys.js');

  // Default OFF: only the literal 'true' enables (a new capability must
  // not appear because a row is absent or the DB read degraded).
  const enabled = (await getSetting(SystemSettingsKeys.SELF_SERVICE_TENANT_CREATION)) === 'true';
  const limitRaw = await getSetting(SystemSettingsKeys.SELF_SERVICE_TENANT_LIMIT);
  const parsedLimit = Number.parseInt(limitRaw ?? '', 10);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 3;

  const owned = await db.select({ id: userTenantAccess.id }).from(userTenantAccess)
    .where(and(
      eq(userTenantAccess.userId, userId),
      eq(userTenantAccess.role, 'owner'),
      eq(userTenantAccess.isActive, true),
    ));
  const used = owned.length;
  const base = { enabled, used, limit };

  // Desktop: the owner (super admin) is always allowed — ClientLedger has no
  // instance toggle or cap for the owner's own companies.
  if (isDesktop()) {
    const u = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (u && u.isActive !== false && u.isSuperAdmin) return { ...base, allowed: true };
  }

  if (!enabled) return { ...base, allowed: false, reason: 'Creating additional businesses is disabled by your administrator.' };

  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user || user.isActive === false) return { ...base, allowed: false, reason: 'Account is not active.' };
  // Portal 'client' accounts and non-owner staff invited into someone
  // else's books don't get to mint tenants; super-admins always may.
  if (user.userType !== 'staff') return { ...base, allowed: false, reason: 'Portal accounts cannot create businesses.' };
  // Ownership gate: the user must OWN at least one active tenancy
  // (anywhere), not merely hold the 'owner' role on the tenant they
  // happen to be switched into right now — an owner browsing a client
  // tenant as bookkeeper must still be able to start a business.
  // `currentRole` deliberately no longer participates in the decision.
  void currentRole;
  if (used === 0 && !user.isSuperAdmin) {
    return { ...base, allowed: false, reason: 'Only a business owner can create a new business.' };
  }
  if (limit !== 0 && used >= limit) {
    return { ...base, allowed: false, reason: `You already own ${used} of ${limit} allowed businesses. Ask your administrator to raise the limit.` };
  }
  return { ...base, allowed: true };
}

/**
 * "New Business (separate books)": a fully-isolated tenant owned by the
 * creator. Unlike createClientTenant: creator role is 'owner' (not
 * accountant) and there is NO appliance-firm join — this is the user's
 * own books, not practice tooling. Gated by the self_service_tenant_*
 * settings; the route relies on THIS check as the security boundary.
 */
export async function createOwnedTenant(creatorUserId: string, currentRole: string, input: { companyName: string; entityType?: string; businessType?: string; systemAccountsOnly?: boolean }): Promise<{ tenantId: string; companyId: string; tenantName: string }> {
  const companyName = input.companyName?.trim();
  if (!companyName) throw AppError.badRequest('companyName is required');

  const eligibility = await getTenantCreationEligibility(creatorUserId, currentRole);
  if (!eligibility.allowed) {
    throw AppError.forbidden(eligibility.reason || 'You are not allowed to create a new business.');
  }

  // NOTE: the cap check above is best-effort against concurrent
  // requests (two simultaneous creates can both pass and overshoot the
  // limit by one) — acceptable for an admin-tunable soft cap; a serialized
  // check would need an advisory lock for a vanishingly rare overshoot.
  const provisioned = await provisionTenant({ ...input, companyName });

  // The access row is what makes the new tenant reachable — if this
  // insert is lost the tenant is orphaned (only a super-admin could see
  // it). provisionTenant's inserts aren't in one transaction with this
  // (its seeding spans services bound to the global db handle), so
  // retry hard and, if we still fail, surface an error naming the
  // tenant so an operator can grant access instead of the user retrying
  // into a pile of orphans.
  let accessErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await db.insert(userTenantAccess).values({
        userId: creatorUserId,
        tenantId: provisioned.tenantId,
        role: 'owner',
      }).onConflictDoNothing();
      accessErr = null;
      break;
    } catch (err) {
      accessErr = err;
    }
  }
  if (accessErr) {
    console.error(`[create-tenant] tenant ${provisioned.tenantId} provisioned but owner access insert failed for user ${creatorUserId}:`, accessErr);
    throw AppError.internal(
      `Your business "${provisioned.tenantName}" was created but could not be linked to your account. Do NOT retry — ask your administrator to grant you access (tenant ${provisioned.tenantId}).`,
    );
  }

  return provisioned;
}

/**
 * Desktop only: the first company created by /api/v1/desktop/initialize.
 * Same as createOwnedTenant's internals — provisionTenant plus an `owner`
 * access row, no firm join — without the eligibility check (the caller is
 * the brand-new owner). On failure every row of the half-built tenant is
 * removed, so no unreachable tenant is left behind, and the error is
 * rethrown.
 */
export async function createDesktopCompany(
  ownerUserId: string,
  input: { companyName: string; businessType?: string; entityType?: string; industry?: string },
): Promise<{ tenantId: string; companyId: string; tenantName: string }> {
  if (!isDesktop()) throw new Error('createDesktopCompany is desktop-only');
  const tenantId = crypto.randomUUID();
  try {
    const provisioned = await provisionTenant({ companyName: input.companyName, businessType: input.businessType, tenantId, entityType: input.entityType });
    if (input.entityType || input.industry) {
      await db.update(companies)
        .set({
          ...(input.entityType ? { entityType: input.entityType } : {}),
          ...(input.industry ? { industry: input.industry } : {}),
        })
        .where(eq(companies.tenantId, tenantId));
    }
    await db.insert(userTenantAccess).values({ userId: ownerUserId, tenantId, role: 'owner' });
    return provisioned;
  } catch (err) {
    const { discardPartialTenant } = await import('./setup.service.js');
    await discardPartialTenant(tenantId);
    throw err;
  }
}

export async function register(input: RegisterInput): Promise<{ user: typeof users.$inferSelect; tokens: AuthTokens }> {
  const email = normalizeEmail(input.email);
  // Check if email already exists across all tenants
  const existingUser = await db.query.users.findFirst({
    where: eq(users.email, email),
  });
  if (existingUser) {
    throw AppError.conflict('An account with this email already exists', 'EMAIL_EXISTS');
  }

  // HIBP breached-password check. Fails open on network error so an
  // HIBP outage doesn't block registration; callers just get the
  // pre-HIBP baseline for that request. Re-checked explicitly on every
  // future password change.
  const breach = await checkPasswordBreached(input.password);
  if (breach.ok && breach.breached) {
    throw AppError.badRequest(
      `This password has appeared in ${breach.count.toLocaleString()} known data breaches and is unsafe to reuse. Pick a different password.`,
      'PASSWORD_BREACHED',
    );
  }

  // Create tenant
  const [tenant] = await db.insert(tenants).values({
    name: input.companyName,
    slug: generateSlug(input.companyName),
  }).returning();

  if (!tenant) {
    throw AppError.internal('Failed to create tenant');
  }

  // Create user
  const passwordHash = await bcrypt.hash(input.password, env.BCRYPT_ROUNDS);
  const [user] = await db.insert(users).values({
    tenantId: tenant.id,
    email,
    passwordHash,
    displayName: input.displayName,
    role: 'owner',
  }).returning();

  if (!user) {
    throw AppError.internal('Failed to create user');
  }

  // Create company and seed COA
  const company = await createCompanyForTenant(tenant.id, input.companyName);
  await seedFromTemplate(tenant.id, input.businessType || 'default');
  await seedEquityRolesBestEffort(tenant.id);
  // The cash-basis Unapplied receipts line (U-152); best effort.
  await seedUnappliedReceiptsBestEffort(tenant.id);

  // New-tenant Practice flag seed (see createClientTenant above).
  await seedFeatureFlags(tenant.id);

  // Create tenant access record
  await db.insert(userTenantAccess).values({ userId: user.id, tenantId: tenant.id, role: 'owner' });

  // Assign the new tenant to the appliance firm so practice staff can
  // manage it and firm/global rules apply — but do NOT make the
  // self-signup user a firm member. The appliance firm spans every
  // tenant on the box; membership would expose the Practice/Firm
  // surfaces and the firm roster/tenant list to a client.
  await assignTenantToApplianceFirm(tenant.id, user.id);

  // Self-signup owners also become a client-portal contact of their own
  // company. Best-effort: a portal-side failure must not fail the signup
  // (the account and tenant are already committed above).
  if (company) {
    try {
      const { createContact } = await import('./portal-contact.service.js');
      const nameParts = (input.displayName || '').trim().split(/\s+/).filter(Boolean);
      await createContact(tenant.id, {
        email,
        firstName: nameParts[0],
        lastName: nameParts.length > 1 ? nameParts.slice(1).join(' ') : undefined,
        companies: [{ companyId: company.id, role: 'owner', financialsAccess: true }],
      }, user.id);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[auth.service] portal-contact auto-create on signup failed:', err instanceof Error ? err.message : err);
    }
  }

  // Generate tokens
  const regAuthTime = new Date();
  const jwtPayload: JwtPayload = { userId: user.id, tenantId: tenant.id, role: user.role, isSuperAdmin: user.isSuperAdmin || false, auth_time: authTimeClaim(regAuthTime) };
  const refreshToken = generateRefreshToken();
  const regSid = await createSession(user.id, refreshToken, { tenantId: tenant.id, role: user.role, authTime: regAuthTime });
  const accessToken = generateAccessToken({ ...jwtPayload, sid: regSid });

  await auditLog(tenant.id, 'create', 'user', user.id, null, { email: user.email }, user.id);

  return {
    user,
    tokens: { accessToken, refreshToken },
  };
}

export async function getAccessibleTenants(userId: string) {
  const rows = await db.execute(sql`
    SELECT uta.tenant_id, uta.role, uta.is_active, uta.last_accessed_at, t.name as tenant_name
    FROM user_tenant_access uta
    JOIN tenants t ON t.id = uta.tenant_id
    WHERE uta.user_id = ${userId} AND uta.is_active = true
    ORDER BY uta.last_accessed_at DESC NULLS LAST, t.name
  `);
  return (rows.rows as any[]).map((r) => ({
    tenantId: r.tenant_id,
    tenantName: r.tenant_name,
    role: r.role,
    lastAccessedAt: r.last_accessed_at ? new Date(r.last_accessed_at).toISOString() : null,
  }));
}

/** Refusal text for a person whose access has been switched off everywhere. */
export const NO_ACTIVE_ACCESS_MESSAGE = 'Your access has been removed. Ask your administrator.';

export type SignInContext = { tenantId: string; role: string };

/**
 * The client and role a new session opens in. Every sign-in path (password,
 * 2FA code, recovery code, passkey, login link) and the token refresh use
 * this one rule, so a person whose access to a client was switched off
 * (Team > Deactivate) can not get back in by another door:
 *
 *   1. the home client, when its access row is not off (role: the row's);
 *   2. else the most recently used client with an active access row;
 *   3. else the home client with users.role, but ONLY when the person has
 *      no access row for the home client at all (accounts from before
 *      access rows, or a creation path that never wrote one). Only an
 *      explicit "off" row takes the home client away;
 *   4. else (home row off, nothing else active): a super admin keeps the
 *      home client; anyone else is refused (403 NO_ACTIVE_ACCESS).
 *
 * Desktop mode: unchanged. Everyone is homed in the workspace, so this
 * returns the home client and users.role, as these callers did before.
 *
 * Returns the refusal instead of throwing so the token refresh can commit
 * its spent-token delete; other callers use `requireSignInContext`.
 */
export async function resolveSignInContext(
  user: { id: string; tenantId: string; role: string; isSuperAdmin?: boolean | null },
  exec: DbOrTx = db,
): Promise<SignInContext | AppError> {
  if (isDesktop()) return { tenantId: user.tenantId, role: user.role };

  const rows = await exec
    .select({
      tenantId: userTenantAccess.tenantId,
      role: userTenantAccess.role,
      isActive: userTenantAccess.isActive,
    })
    .from(userTenantAccess)
    .innerJoin(tenants, eq(tenants.id, userTenantAccess.tenantId))
    .where(eq(userTenantAccess.userId, user.id))
    .orderBy(sql`${userTenantAccess.lastAccessedAt} DESC NULLS LAST`, asc(tenants.name));

  const home = rows.find((r) => r.tenantId === user.tenantId);
  // "Off" is an explicit false; a row with no value counts as on for home.
  if (home && home.isActive !== false) return { tenantId: user.tenantId, role: home.role || user.role };
  const other = rows.find((r) => r.isActive === true);
  if (other) return { tenantId: other.tenantId, role: other.role || user.role };
  if (!home || user.isSuperAdmin) return { tenantId: user.tenantId, role: user.role };
  return new AppError(403, NO_ACTIVE_ACCESS_MESSAGE, 'NO_ACTIVE_ACCESS');
}

/** `resolveSignInContext`, throwing the refusal. For the sign-in paths. */
export async function requireSignInContext(
  user: { id: string; tenantId: string; role: string; isSuperAdmin?: boolean | null },
  exec: DbOrTx = db,
): Promise<SignInContext> {
  const ctx = await resolveSignInContext(user, exec);
  if (ctx instanceof AppError) throw ctx;
  return ctx;
}

// A real bcrypt hash of an empty input. Used to equalize timing when the
// login path gets an email that isn't registered: we still run bcrypt.compare
// so the response time matches the user-exists branch. Without this, an
// attacker can enumerate valid emails by measuring whether a login attempt
// ran bcrypt (~200ms) or returned immediately (~10ms).
const DUMMY_PASSWORD_HASH =
  '$2b$12$CwTycUXWue0Thq9StjUM0uJ8lGwkE1dKtDSpFQNshLQ4uMRGjB3sC';

const SUPER_ADMIN_LOCK_MINUTES = 30;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function login(input: LoginInput): Promise<{ user: typeof users.$inferSelect; tokens: AuthTokens; accessibleTenants: any[] }> {
  const MAX_LOGIN_ATTEMPTS = 5;

  const email = normalizeEmail(input.email);
  const user = await db.query.users.findFirst({
    where: eq(users.email, email),
  });

  if (!user) {
    // Equalize timing with the user-exists path — always run a bcrypt
    // compare so enumeration via response time isn't possible. Discard
    // the result, fall through to the same error.
    await bcrypt.compare(input.password, DUMMY_PASSWORD_HASH);
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  // Account lockout — CLOUDFLARE_TUNNEL_PLAN Phase 3.
  // Locked accounts stay locked until a super-admin explicitly
  // unlocks them via POST /admin/users/:id/unlock. Previously the
  // record carried a loginLockedUntil timestamp that auto-released
  // after 15 minutes, which made sustained credential-stuffing free
  // (attacker waits 16 min, tries another 5). Admin-unlock removes
  // that cheap oracle; loginLockedUntil being set (to any date past
  // or future) blocks login.
  //
  // EXCEPTION — super-admins get a TIMED lock (SUPER_ADMIN_LOCK_MINUTES)
  // instead of admin-unlock: with a single super-admin on the box, five
  // bad guesses at their email would otherwise lock the only account
  // able to unlock anything (recovery = raw SQL). The per-account and
  // per-IP limiters still bound the guess rate.
  const now = Date.now();
  const isLocked = !!user.loginLockedUntil
    && (!user.isSuperAdmin || new Date(user.loginLockedUntil).getTime() > now);

  const validPassword = await bcrypt.compare(input.password, user.passwordHash);

  // Account-state disclosure only AFTER the password is verified. Telling
  // a caller "this account is locked / deactivated" on a wrong password
  // was a free existence + state oracle for anyone guessing emails; the
  // legitimate owner (who knows the password) still gets the real reason.
  if (!validPassword) {
    if (isLocked || !user.isActive) {
      // Don't advance the counter or write an audit row for an account
      // that can't log in anyway — keep the audit trail meaningful.
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    // An EXPIRED super-admin timed lock starts a fresh window: otherwise the
    // stale count (already ≥ MAX) would re-lock on the very next typo.
    const expiredTimedLock = !!user.loginLockedUntil && user.isSuperAdmin && new Date(user.loginLockedUntil).getTime() <= now;
    const attempts = expiredTimedLock ? 1 : (user.loginFailedAttempts || 0) + 1;
    // When the threshold is hit, stamp the lockout: "now" as a sentinel
    // for regular users (any truthy value = locked until admin unlock),
    // or a future release time for super-admins.
    const lockUntil = attempts >= MAX_LOGIN_ATTEMPTS
      ? (user.isSuperAdmin ? new Date(now + SUPER_ADMIN_LOCK_MINUTES * 60_000) : new Date())
      : null;
    const counted = await db.update(users)
      .set({ loginFailedAttempts: attempts, loginLockedUntil: lockUntil, updatedAt: new Date() })
      .where(whilePasswordIs(user))
      .returning({ id: users.id });
    // Desktop: the password was set anew since; the try says nothing about it.
    if (isDesktop() && counted.length === 0) throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    // Audit the failed attempt so the login-events view is complete.
    // The user's own id is carried as both entityId and userId so the
    // row is attributable even when the attempt is from a third party
    // guessing the email — the audit trail still captures which account
    // was targeted.
    // Desktop: the user's companies, not the unreadable workspace.
    for (const t of await auditTenantsForUser(user.tenantId, user.id)) {
      await auditLog(
        t,
        'login',
        'user_login_failed',
        user.id,
        null,
        { attempts, locked: !!lockUntil, reason: 'invalid_password' },
        user.id,
      );
    }
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  if (!user.isActive) {
    throw AppError.forbidden(
      'This account has been deactivated. Please contact your administrator.',
      'ACCOUNT_DEACTIVATED',
    );
  }
  if (isLocked) {
    const remainingMin = user.isSuperAdmin && user.loginLockedUntil
      ? Math.max(1, Math.ceil((new Date(user.loginLockedUntil).getTime() - now) / 60_000))
      : SUPER_ADMIN_LOCK_MINUTES;
    throw AppError.forbidden(
      user.isSuperAdmin
        ? `This account is temporarily locked after too many failed sign-in attempts. Try again in ${remainingMin} minute${remainingMin === 1 ? '' : 's'}.`
        : 'This account is locked due to too many failed login attempts. Contact your administrator to unlock it.',
      'ACCOUNT_LOCKED',
    );
  }

  // Reset failed attempts on successful login (also clears an expired
  // super-admin timed lock).
  if ((user.loginFailedAttempts && user.loginFailedAttempts > 0) || user.loginLockedUntil) {
    await db.update(users)
      .set({ loginFailedAttempts: 0, loginLockedUntil: null, updatedAt: new Date() })
      .where(whilePasswordIs(user));
  }

  // Update last login
  await db.update(users)
    .set({ lastLoginAt: new Date() })
    .where(whilePasswordIs(user));

  // U-293: during maintenance only the holder's user signs in (503 MAINTENANCE).
  await assertMaintenanceAllowsUser(user.id);

  // Get accessible tenants
  const accessibleTenants = await getAccessibleTenants(user.id);

  // The client and role the session opens in. Server mode: the shared
  // sign-in rule, which refuses a person whose access was switched off
  // (403 NO_ACTIVE_ACCESS) instead of falling back to the home client.
  // Desktop keeps its own rule: the home workspace, or the first company.
  let tenantId: string;
  let role: string;
  if (isDesktop()) {
    const activeTenant = accessibleTenants.find((t) => t.tenantId === user.tenantId) || accessibleTenants[0];
    tenantId = activeTenant?.tenantId || user.tenantId;
    role = activeTenant?.role || user.role;
  } else {
    ({ tenantId, role } = await requireSignInContext(user));
  }

  const tokens = await issueSignInSession(
    { userId: user.id, tenantId, role, isSuperAdmin: user.isSuperAdmin || false }, passwordFingerprint(user.passwordHash));
  if (!tokens) throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');

  await auditLog(tenantId, 'login', 'user', user.id, null, null, user.id);

  return {
    user,
    tokens,
    accessibleTenants,
  };
}

/** The user and the role a switch into a company gives them, or the refusal. */
async function companyToOpen(userId: string, targetTenantId: string): Promise<{ user: typeof users.$inferSelect; role: string }> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  // Desktop: a super admin may switch into any tenant, so make sure the
  // target still exists (a deleted company must not become a session).
  if (isDesktop()) {
    const exists = typeof targetTenantId === 'string' && UUID_RE.test(targetTenantId)
      && !!(await db.query.tenants.findFirst({ where: eq(tenants.id, targetTenantId), columns: { id: true } }));
    if (!exists) throw new AppError(404, 'That company does not exist.', 'TENANT_NOT_FOUND');
  }

  // U-05 E5b: a company being deleted (or deleted) can not become a session.
  assertTenantNotFenced(targetTenantId);

  // A scratch (test-restore) copy of an archive can never be opened, super
  // admins included (U-05, N4): it is a verified copy that the sweep removes.
  if (typeof targetTenantId === 'string' && UUID_RE.test(targetTenantId)) {
    const scratch = await db.execute(sql`SELECT 1 FROM tenant_archive_imports WHERE tenant_id = ${targetTenantId} AND scratch = true`);
    if (scratch.rows.length > 0) {
      throw AppError.forbidden('This is a scratch copy used for a test restore; it cannot be opened.', 'SCRATCH_TENANT');
    }
  }

  // Verify access to the target tenant
  const access = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, targetTenantId)),
  });

  // Super admins can switch to any tenant even without explicit access
  if (!user.isSuperAdmin && (!access || !access.isActive)) {
    throw AppError.forbidden('You do not have access to this tenant');
  }

  return { user, role: access?.role || 'owner' };
}

/**
 * The company switch of a person acting as `userId` (desktop): another
 * acting-as token for the company, tied to the same sign-in and ending when
 * the first would. No session is made for the person acted as.
 */
export async function switchActingAs(userId: string, targetTenantId: string, acting: ActingSession): Promise<{ accessToken: string }> {
  const { user, role } = await companyToOpen(userId, targetTenantId);
  const claims = {
    userId: user.id, tenantId: targetTenantId, role, isSuperAdmin: false,
    impersonating: acting.adminId, acting_sid: acting.chainId, exp: acting.expiresAt,
  };
  return { accessToken: jwt.sign(claims, env.JWT_SECRET) };
}

export async function switchTenant(
  userId: string,
  targetTenantId: string,
  priorRefreshToken?: string,
  /** `auth_time` (unix seconds) of the JWT that authorised this call. */
  callerAuthTime?: number,
  /** The session chain (`sid`) of the JWT that authorised this call (desktop maintenance follows it). */
  callerChainId?: string,
): Promise<AuthTokens> {
  const { user, role } = await companyToOpen(userId, targetTenantId);
  // Carry the original authentication time across the switch. A switch is
  // NOT a fresh authentication, so auth_time must never reset here —
  // otherwise a session-holder could call switch-tenant (even to the same
  // tenant, or via /api/v2/tenants/switch which has no cookie) every <12h
  // and sidestep JWT_ADMIN_ABSOLUTE_MAX_AGE forever. Take the OLDEST of the
  // prior session row's auth_time and the calling JWT's auth_time claim;
  // "now" is only for a caller that carries neither (pre-0157 chains).
  const candidates: Date[] = [];
  // The switch continues the prior session's chain (U-290), so revoking that
  // chain still ends this one; without a prior session it starts a chain.
  let switchChainId: string = crypto.randomUUID();
  if (priorRefreshToken) {
    const found = await db.query.sessions.findFirst({ where: eq(sessions.refreshTokenHash, hashToken(priorRefreshToken)) });
    // A prior row from another signing secret counts as absent (its chain and
    // auth time are not carried on); it is still deleted below.
    const prior = found && sessionFromCurrentSecret(found.secretFp) ? found : undefined;
    const fromPrior = prior?.authTime ?? prior?.createdAt ?? null;
    if (fromPrior) candidates.push(fromPrior);
    if (prior) {
      assertSessionDevice(prior.deviceId);
      switchChainId = prior.chainId;
    }
  }
  if (typeof callerAuthTime === 'number' && Number.isFinite(callerAuthTime) && callerAuthTime > 0) {
    candidates.push(new Date(callerAuthTime * 1000));
  }
  const switchAuthTime: Date | null = candidates.length
    ? new Date(Math.min(...candidates.map((d) => d.getTime())))
    : null;
  const jwtPayload: JwtPayload = { userId: user.id, tenantId: targetTenantId, role, isSuperAdmin: user.isSuperAdmin || false, auth_time: authTimeClaim(switchAuthTime), sid: switchChainId };
  const accessToken = generateAccessToken(jwtPayload);
  const refreshToken = generateRefreshToken();

  // Revoke the prior refresh token *and* issue the new one in a single
  // transaction. Previously switchTenant minted a new pair while leaving
  // the old refresh token valid — a compromised browser tab under the old
  // tenant context could keep refreshing long after the user switched.
  await db.transaction(async (tx) => {
    // Desktop: only a live session goes on into another company.
    await lockUserForSession(tx, user.id);
    await assertSessionLiveInTx(tx, user.id, callerChainId);
    if (priorRefreshToken) {
      await tx.delete(sessions).where(eq(sessions.refreshTokenHash, hashToken(priorRefreshToken)));
    }
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);
    await tx.insert(sessions).values({
      userId: user.id,
      refreshTokenHash: hashToken(refreshToken),
      expiresAt,
      // Bind the session to the switched-into tenant/role so a later token
      // refresh preserves the switch instead of reverting to the home tenant.
      tenantId: targetTenantId,
      role,
      authTime: switchAuthTime ?? new Date(),
      chainId: switchChainId,
      deviceId: currentLanContext()?.device ?? null,
      secretFp: sessionSecretFingerprint(),
    });
    // Desktop: a switch that starts a new chain takes the caller's maintenance
    // hold with it, so the holder keeps the books (P33 review B1).
    await followHoldInTx(tx, callerChainId, switchChainId);
    // Mark this tenant as most-recently-accessed for the switcher's "recent"
    // ordering. No-ops for a super-admin with no explicit access row.
    await tx.update(userTenantAccess)
      .set({ lastAccessedAt: new Date() })
      .where(and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, targetTenantId)));
  });
  forgetMaintenanceCache();

  // Enforce the per-user session cap. The `priorRefreshToken` branch
  // above keeps net count unchanged, but the api-v2 switchTenant path
  // doesn't pass a prior token and would otherwise grow sessions
  // without bound. Running the trim here handles both paths
  // consistently and is idempotent when nothing needs trimming.
  await trimOldestSessions(user.id);

  return { accessToken, refreshToken };
}

/**
 * Drop the oldest active sessions for a user until MAX_SESSIONS_PER_USER
 * remain. Called after any flow that might push the user over the cap.
 * Idempotent — a no-op when the user already has ≤ the cap.
 */
async function trimOldestSessions(userId: string, exec: DbOrTx = db): Promise<void> {
  const active = await exec.select({ id: sessions.id, createdAt: sessions.createdAt, chainId: sessions.chainId })
    .from(sessions)
    .where(and(
      eq(sessions.userId, userId),
      sql`${sessions.expiresAt} > NOW()`,
    ))
    .orderBy(asc(sessions.createdAt));

  const max = env.MAX_SESSIONS_PER_USER;
  if (active.length > max) {
    // Desktop: the maintenance holder's chain is never trimmed (P33 review B1);
    // it still counts toward the cap, so the oldest other chains go instead.
    const holder = await holdChain();
    const candidates = holder ? active.filter((s) => s.chainId !== holder) : active;
    const toDrop = candidates.slice(0, active.length - max).map((s) => s.id);
    if (toDrop.length > 0) await exec.delete(sessions).where(inArray(sessions.id, toDrop));
  }
}

/**
 * Rotates a refresh token. The old row's delete, the lookups and the new
 * row's insert are one transaction, so the session chain is never without a
 * live row (LAN mode checks it on every request, U-290). Refusals commit the
 * delete (a refused token is spent) and are thrown after it.
 */
export async function refresh(refreshToken: string): Promise<AuthTokens> {
  const out = await db.transaction((tx) => refreshWithin(tx, refreshToken));
  if (out instanceof AppError) throw out;
  return out;
}

async function refreshWithin(exec: DbOrTx, refreshToken: string): Promise<AuthTokens | AppError> {
  const tokenHash = hashToken(refreshToken);

  // Desktop: in turn with a password change of the same user.
  if (isDesktop()) {
    const [held] = await exec.select({ userId: sessions.userId }).from(sessions).where(eq(sessions.refreshTokenHash, tokenHash)).limit(1);
    if (held) await lockUserForSession(exec, held.userId);
  }

  // Atomic delete-and-return: only the caller that wins the race actually
  // gets the session row. A concurrent second call (e.g., two browser tabs
  // both detecting an expired access token at the same instant) gets an
  // empty result and throws cleanly. This preserves the replay-protection
  // guarantee that refresh-token rotation is supposed to give: any second
  // use of a rotated token is rejected.
  //
  // The previous implementation did findFirst → check → delete → insert
  // as four separate statements, so two tabs could both observe the
  // session, both delete it (one is a no-op), and both mint new tokens.
  // That's fine for usability but breaks replay protection — an attacker
  // who somehow got a copy of the refresh token would be able to use it
  // alongside the legitimate user instead of being detected.
  const [session] = await exec.delete(sessions)
    .where(eq(sessions.refreshTokenHash, tokenHash))
    .returning();

  if (!session) {
    return AppError.unauthorized('Invalid refresh token');
  }

  if (new Date() > session.expiresAt) {
    return AppError.unauthorized('Refresh token expired');
  }

  // session-secret-generation-v1: a session issued under another JWT_SECRET
  // (desktop: before a full restore moved the secret on) does not refresh.
  // A row from before migration 0304 has no fingerprint: it refreshes, and
  // the rotated row below records the current one.
  if (!sessionFromCurrentSecret(session.secretFp)) {
    return AppError.unauthorized('Session was issued under an earlier signing secret', 'SESSION_SECRET_CHANGED');
  }

  // U-293: during maintenance only the holder's chain refreshes (503 MAINTENANCE).
  try {
    await assertMaintenanceAllowsChain(session.chainId);
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }
  // U-290: a session refreshes only from the device it was created on (the
  // row is already gone, so a stolen token is spent either way).
  try {
    assertSessionDevice(session.deviceId);
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }

  // Get user (after we've claimed the session row, so even if user lookup
  // fails the old refresh token is already invalidated)
  const user = await exec.query.users.findFirst({
    where: eq(users.id, session.userId),
  });

  if (!user || !user.isActive) {
    return AppError.unauthorized('User not found or deactivated');
  }

  // Preserve the TENANT the session was operating under, so an expired
  // access token refreshed mid-session doesn't silently revert a tenant
  // switch (the root cause of "it switched tenants on me and wiped my
  // inputs"). Pre-migration sessions have no stored context — fall back to
  // the user's home tenant.
  let effectiveTenantId = session.tenantId ?? user.tenantId;

  // SECURITY: the ROLE is always re-derived from CURRENT database state,
  // never from the stored session row. Trusting session.role let a demoted
  // user keep their old role indefinitely — every refresh re-minted (and
  // re-persisted) the stale role. Home tenant → users.role; switched tenant
  // → the (re-verified) userTenantAccess.role.
  let effectiveRole = user.role;

  // If the session is scoped to a non-home tenant, re-verify the user still
  // has active access before re-issuing — revoked access must not keep
  // refreshing into it. Super-admins retain cross-tenant access.
  if (effectiveTenantId !== user.tenantId) {
    const access = await exec.query.userTenantAccess.findFirst({
      where: and(eq(userTenantAccess.userId, user.id), eq(userTenantAccess.tenantId, effectiveTenantId)),
    });
    if (access?.isActive) {
      effectiveRole = access.role || user.role;
    } else if (user.isSuperAdmin) {
      // Super-admins keep cross-tenant scope without an access row.
      effectiveRole = session.role ?? user.role;
    } else {
      effectiveTenantId = user.tenantId;
      effectiveRole = user.role;
    }
  }

  // The home client is re-verified too (server mode). Only an explicit
  // "off" access row takes it away (Team > Deactivate); a person with no
  // home row keeps it. When it is off the session moves to the most
  // recently used client that is still on, and with none it ends here
  // (the spent token's delete still commits). Super admins keep home.
  if (!isDesktop() && effectiveTenantId === user.tenantId && !user.isSuperAdmin) {
    const homeAccess = await exec.query.userTenantAccess.findFirst({
      where: and(eq(userTenantAccess.userId, user.id), eq(userTenantAccess.tenantId, user.tenantId)),
    });
    if (homeAccess && homeAccess.isActive === false) {
      const next = await resolveSignInContext(user, exec);
      if (next instanceof AppError) {
        return AppError.unauthorized(NO_ACTIVE_ACCESS_MESSAGE, 'ACCESS_REVOKED');
      }
      effectiveTenantId = next.tenantId;
      effectiveRole = next.role;
    }
  }

  // Desktop: the home tenant is the workspace, and users.role is the role
  // the user was created with for a company. In the workspace the role is
  // the workspace access row's (readonly for everyone but the owner), as
  // login reports it; without an active row, readonly.
  if (isDesktop() && effectiveTenantId === user.tenantId) {
    const wsAccess = await exec.query.userTenantAccess.findFirst({
      where: and(eq(userTenantAccess.userId, user.id), eq(userTenantAccess.tenantId, user.tenantId)),
    });
    effectiveRole = wsAccess?.isActive ? (wsAccess.role || 'readonly') : 'readonly';
  }

  // Preserve the chain's original authentication time (pre-0157 rows fall
  // back to the row's createdAt) so auth_time never resets on refresh.
  const chainAuthTime = session.authTime ?? session.createdAt ?? new Date();
  const jwtPayload: JwtPayload = { userId: user.id, tenantId: effectiveTenantId, role: effectiveRole, isSuperAdmin: user.isSuperAdmin || false, auth_time: authTimeClaim(chainAuthTime) };
  const newRefreshToken = generateRefreshToken();
  const sid = await createSession(user.id, newRefreshToken, { tenantId: effectiveTenantId, role: effectiveRole, authTime: chainAuthTime, chainId: session.chainId }, exec);
  const newAccessToken = generateAccessToken({ ...jwtPayload, sid });

  return { accessToken: newAccessToken, refreshToken: newRefreshToken };
}

export async function logout(refreshToken: string): Promise<void> {
  const tokenHash = hashToken(refreshToken);
  await db.delete(sessions).where(eq(sessions.refreshTokenHash, tokenHash));
}

// Issue a fresh 1-hour reset token for a known user and email the link.
// Shared by the self-service forgot-password flow and the owner/admin
// "send password reset" actions (Team page, admin user list).
async function issuePasswordReset(userId: string, email: string): Promise<void> {
  // U-297: an agent user has no password to reset (forgot-password stays silent).
  const [target] = await db.select({ userType: users.userType, isSuperAdmin: users.isSuperAdmin }).from(users).where(eq(users.id, userId)).limit(1);
  if (target?.userType === 'agent' || (target && noEmailedLinks(target))) return;
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date();
  expiresAt.setHours(expiresAt.getHours() + 1); // 1 hour expiry

  // Invalidate any existing tokens for this user
  await db.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));

  // Store the hashed token
  await db.insert(passwordResetTokens).values({
    userId,
    tokenHash,
    expiresAt,
  });

  // Send the email (uses system SMTP, falls back to stub if not configured)
  await systemEmail.sendPasswordResetEmail(email, rawToken);
}

export async function forgotPassword(email: string): Promise<void> {
  const normalized = normalizeEmail(email);
  const user = await db.query.users.findFirst({
    where: eq(users.email, normalized),
  });

  // Always return success to prevent email enumeration. Desktop: a main Admin
  // gets no link, and leaves here exactly as an unknown address does.
  if (!user || noEmailedLinks(user)) return;

  await issuePasswordReset(user.id, normalized);
}

/**
 * Owner-triggered password-reset email from the Team page. Tenant-scoped
 * like the other team-management actions: the target must have access to
 * the caller's tenant. Unlike the admin set-password tool this never
 * reveals or sets a password — it just emails the user a reset link.
 */
export async function sendPasswordReset(tenantId: string, userId: string, actorUserId?: string): Promise<{ email: string }> {
  const access = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)),
  });
  if (!access) throw AppError.notFound('User access not found');
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');
  // Same boundary as updateUser: only the home company manages a user's
  // credentials, and super-admins are managed by super-admins only.
  if (user.isSuperAdmin || user.tenantId !== tenantId) {
    throw AppError.forbidden('Only the user\'s home company can send a password reset for this account', 'USER_MANAGED_ELSEWHERE');
  }

  await issuePasswordReset(user.id, user.email);
  await auditLog(tenantId, 'update', 'user', user.id, null, { action: 'password_reset_email_sent' }, actorUserId);
  return { email: user.email };
}

/**
 * Super-admin variant for the admin user list — no tenant scoping (the
 * admin surface is cross-tenant), same email-only semantics. Desktop: not
 * for a main Admin, who gets no emailed link.
 */
export async function sendPasswordResetById(userId: string): Promise<{ email: string }> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');
  if (noEmailedLinks(user)) {
    throw AppError.forbidden('The main Admin resets their password with the recovery key', 'SUPER_ADMIN_TARGET');
  }
  await issuePasswordReset(user.id, user.email);
  return { email: user.email };
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

  const resetRecord = await db.query.passwordResetTokens.findFirst({
    where: eq(passwordResetTokens.tokenHash, tokenHash),
  });

  if (!resetRecord) {
    throw AppError.badRequest('Invalid or expired reset token');
  }

  // Desktop: no link works for a main Admin, whenever it was made. It is an
  // unknown one, whatever state it is in.
  if (isDesktop()) {
    const target = await db.query.users.findFirst({ where: eq(users.id, resetRecord.userId), columns: { isSuperAdmin: true } });
    if (target && noEmailedLinks(target)) throw AppError.badRequest('Invalid or expired reset token');
  }

  if (resetRecord.usedAt) {
    throw AppError.badRequest('This reset link has already been used');
  }

  if (new Date() > resetRecord.expiresAt) {
    await db.delete(passwordResetTokens).where(eq(passwordResetTokens.id, resetRecord.id));
    throw AppError.badRequest('Reset token has expired. Please request a new one.');
  }

  // HIBP breached-password check on password-reset too — the reset
  // path is the most common way users set a new password, so blocking
  // here is where the protection actually matters in practice. Fails
  // open on HIBP outage.
  const breach = await checkPasswordBreached(newPassword);
  if (breach.ok && breach.breached) {
    throw AppError.badRequest(
      `This password has appeared in ${breach.count.toLocaleString()} known data breaches and is unsafe to reuse. Pick a different password.`,
      'PASSWORD_BREACHED',
    );
  }

  // Update password
  const passwordHash = await bcrypt.hash(newPassword, env.BCRYPT_ROUNDS);
  // A completed reset also clears a sign-in lockout: the person has just
  // proved they control the mailbox, which a password guesser does not.
  const [before] = await db
    .select({ tenantId: users.tenantId, failedAttempts: users.loginFailedAttempts, lockedUntil: users.loginLockedUntil })
    .from(users).where(eq(users.id, resetRecord.userId)).limit(1);
  await db.transaction(async (tx) => {
    await tx.update(users).set({
      passwordHash, passwordChangeRequired: false, loginFailedAttempts: 0, loginLockedUntil: null, updatedAt: new Date(),
    }).where(eq(users.id, resetRecord.userId));
    // Desktop: the link is used up with the password it sets, so it sets one.
    if (isDesktop()) {
      const used = await tx.update(passwordResetTokens).set({ usedAt: new Date() })
        .where(and(eq(passwordResetTokens.id, resetRecord.id), isNull(passwordResetTokens.usedAt)))
        .returning({ id: passwordResetTokens.id });
      if (used.length === 0) throw AppError.badRequest('This reset link has already been used');
    }
    await passwordChangedInTx(tx, resetRecord.userId);
  });
  if (before && ((before.failedAttempts || 0) > 0 || before.lockedUntil)) {
    // Desktop: the user's companies, not the unreadable workspace.
    for (const t of await auditTenantsForUser(before.tenantId, resetRecord.userId)) {
      await auditLog(
        t,
        'update',
        'user_login_unlocked',
        resetRecord.userId,
        { failedAttempts: before.failedAttempts || 0, wasLocked: !!before.lockedUntil },
        { failedAttempts: 0, wasLocked: false, reason: 'password_reset' },
        resetRecord.userId,
      );
    }
  }

  // Mark this token as used and purge any other outstanding reset tokens for
  // the user so a stolen reset link can't race the legitimate one.
  await db.update(passwordResetTokens).set({ usedAt: new Date() })
    .where(eq(passwordResetTokens.id, resetRecord.id));
  await db.delete(passwordResetTokens).where(
    and(
      eq(passwordResetTokens.userId, resetRecord.userId),
      sql`${passwordResetTokens.usedAt} IS NULL`,
    ),
  );

  // A password reset is a trust-boundary event: every refresh token that
  // existed before this point must be invalidated, otherwise an attacker
  // who captured a refresh token keeps session access across the reset.
  await db.delete(sessions).where(eq(sessions.userId, resetRecord.userId));
}

/**
 * Logged-in password change. Requires the current password — this is the
 * whole authorization for the operation, so a wrong guess is audited.
 * Like resetPassword this is a trust-boundary event: ALL sessions are
 * revoked; the route immediately re-issues one for the current device via
 * issueSession, which also rotates that device's refresh token.
 *
 * Desktop: the change holds only while the password is still the one checked
 * (else 400 INVALID_CURRENT_PASSWORD), and the session that replaces the
 * caller's (`replacement`) is stored in the same transaction, so whatever sets
 * the password next ends it too. Its tokens are returned; null on the server
 * and without a `replacement`.
 */
export async function changePassword(
  userId: string,
  input: { currentPassword: string; newPassword: string },
  // The session's tenant. Desktop: the row goes to this company, or to the
  // user's companies from a workspace session (auditTenantsForUser).
  contextTenantId?: string | null,
  replacement?: JwtPayload,
  /** Desktop: the caller's session chain, which must still be live for `replacement` to take its place. */
  callerChainId?: string,
): Promise<AuthTokens | null> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');
  const audit = async (entityType: string, after: unknown | null) => {
    for (const t of await auditTenantsForUser(user.tenantId, userId, contextTenantId)) {
      await auditLog(t, 'update', entityType, userId, null, after, userId);
    }
  };

  const validPassword = await bcrypt.compare(input.currentPassword, user.passwordHash);
  if (!validPassword) {
    // Audited but NOT counted toward login lockout: the lockout is
    // admin-unlock-only, so counting here would let anyone at an unlocked
    // browser lock the account out. The per-user rate limit on the route
    // bounds guessing instead.
    await audit('user_password_change_failed', null);
    // 400, not 401 — the web apiClient treats any 401 as an expired access
    // token and burns a refresh+retry cycle on it.
    throw AppError.badRequest('Current password is incorrect', 'INVALID_CURRENT_PASSWORD');
  }

  if (await bcrypt.compare(input.newPassword, user.passwordHash)) {
    throw AppError.badRequest('New password must be different from the current password', 'PASSWORD_UNCHANGED');
  }

  const breach = await checkPasswordBreached(input.newPassword);
  if (breach.ok && breach.breached) {
    throw AppError.badRequest(
      `This password has appeared in ${breach.count.toLocaleString()} known data breaches and is unsafe to reuse. Pick a different password.`,
      'PASSWORD_BREACHED',
    );
  }

  const passwordHash = await bcrypt.hash(input.newPassword, env.BCRYPT_ROUNDS);
  // Choosing a password clears a temporary password's must-change (U-230).
  const { ended, tokens } = await db.transaction(async (tx) => {
    const changed = await tx.update(users).set({ passwordHash, passwordChangeRequired: false, updatedAt: new Date() })
      .where(whilePasswordIs(user)).returning({ isActive: users.isActive });
    if (isDesktop() && !changed[0]?.isActive) throw AppError.badRequest('Current password is incorrect', 'INVALID_CURRENT_PASSWORD');
    await assertSessionLiveInTx(tx, userId, callerChainId);
    const gone = await passwordChangedInTx(tx, userId);
    return { ended: gone, tokens: isDesktop() && replacement ? await issueSession(replacement, tx) : null };
  });

  // Desktop: done above, before the replacement was stored.
  if (!isDesktop()) await db.delete(sessions).where(eq(sessions.userId, userId));

  await audit('user_password_change', { sessionsRevoked: true, ...ended });
  return tokens;
}

export async function inviteUser(tenantId: string, input: { email: string; displayName: string; role: string; userType?: 'staff' | 'client' }, inviterUserId?: string): Promise<{ user: typeof users.$inferSelect; temporaryPassword: string | null; existingUser: boolean }> {
  const role = input.role || 'accountant';
  const userType = input.userType === 'client' ? 'client' : 'staff';
  const email = normalizeEmail(input.email);

  // Desktop: users are invited into companies, never into the workspace.
  if (isDesktop()) await assertNotWorkspace(tenantId);

  // Check if user already exists
  const existing = await db.query.users.findFirst({ where: eq(users.email, email) });

  if (existing) {
    // Never let a tenant owner attach a super-admin to their tenant. Super
    // admins already reach every tenant, so the only effect of the grant
    // would be to make the super-admin "manageable" from this tenant's
    // Team page (email rewrite / reset mail) — the first hop of an
    // account-takeover chain. Respond as if the invite went through so
    // this isn't a super-admin-email oracle.
    if (existing.isSuperAdmin) {
      await auditLog(tenantId, 'create', 'user_access', existing.id, null, { email: existing.email, role, refused: 'super_admin_target' }, undefined);
      return { user: existing, temporaryPassword: null, existingUser: true };
    }
    // User exists — check if they already have access to this tenant
    const existingAccess = await db.query.userTenantAccess.findFirst({
      where: and(eq(userTenantAccess.userId, existing.id), eq(userTenantAccess.tenantId, tenantId)),
    });
    if (existingAccess) {
      if (existingAccess.isActive) throw AppError.conflict('This user already has access to this tenant');
      // Reactivate
      await db.update(userTenantAccess).set({ isActive: true, role }).where(eq(userTenantAccess.id, existingAccess.id));
    } else {
      // Grant access to this tenant
      await db.insert(userTenantAccess).values({ userId: existing.id, tenantId, role });
    }
    await auditLog(tenantId, 'create', 'user_access', existing.id, null, { email: existing.email, role }, undefined);

    // Send access granted email. Fire-and-forget — failing to send the
    // notification mustn't block the grant. Log so an admin can see if
    // SMTP is broken and follow up with the user manually.
    const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
    systemEmail.sendAccessGrantedEmail(existing.email, tenant?.name || 'Company').then((subject) => recordStaffEmail({
      tenantId, kind: 'team_access_granted', subject, recipientUserIds: [existing.id],
      sourceEntityType: 'user', sourceEntityId: existing.id, ...(inviterUserId ? { actorUserId: inviterUserId } : {}),
    })).catch((err) => {
      // eslint-disable-next-line no-console
      console.warn(`[auth.service] access-granted email to user ${existing.id} failed:`, err?.message ?? err);
    });

    return { user: existing, temporaryPassword: null, existingUser: true };
  }

  // New user — create account + access
  const temporaryPassword = crypto.randomBytes(8).toString('hex');
  const passwordHash = await bcrypt.hash(temporaryPassword, env.BCRYPT_ROUNDS);

  // Desktop: every user is homed in the workspace (readonly access there)
  // and reaches the inviting company through its access row.
  const workspaceId = isDesktop() ? await requireWorkspaceTenantId() : null;

  const [user] = await db.insert(users).values({
    tenantId: workspaceId ?? tenantId,
    email,
    passwordHash,
    displayName: input.displayName,
    role,
    userType,
    // Desktop (U-230): the invite's temporary password must be changed at
    // the first sign-in. The server keeps its flow (no must-change screen).
    passwordChangeRequired: isDesktop(),
  }).returning();

  if (!user) throw AppError.internal('Failed to create user');

  if (workspaceId) {
    await db.insert(userTenantAccess).values([
      { userId: user.id, tenantId: workspaceId, role: 'readonly' },
      { userId: user.id, tenantId, role },
    ]);
  } else {
    await db.insert(userTenantAccess).values({ userId: user.id, tenantId, role });
  }
  await auditLog(tenantId, 'create', 'user', user.id, null, { email: user.email, role }, undefined);

  // Send invite email with temporary credentials. Fire-and-forget but
  // log on failure — temporaryPassword is returned to the caller so the
  // admin can hand it off manually if email isn't reaching the user.
  // The email template reads "<inviterName> has invited you", so resolve
  // the actual inviter — passing the invitee's own name here made the
  // email say "Bob has invited you" to Bob.
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
  const inviter = inviterUserId ? await db.query.users.findFirst({ where: eq(users.id, inviterUserId) }) : null;
  const inviterName = inviter?.displayName || inviter?.email || 'An administrator';
  systemEmail.sendInviteEmail(user.email, inviterName, tenant?.name || 'Company', temporaryPassword).then((subject) => recordStaffEmail({
    tenantId, kind: 'team_invite', subject, recipientUserIds: [user.id],
    sourceEntityType: 'user', sourceEntityId: user.id, ...(inviterUserId ? { actorUserId: inviterUserId } : {}),
  })).catch((err) => {
    // eslint-disable-next-line no-console
    console.warn(`[auth.service] invite email to user ${user.id} failed:`, err?.message ?? err);
  });

  return { user, temporaryPassword, existingUser: false };
}

export async function listTenantUsers(tenantId: string) {
  const rows = await db.execute(sql`
    SELECT u.id, u.email, u.display_name, u.role as user_role, u.user_type, u.is_active as user_active,
      u.is_super_admin, u.last_login_at, u.created_at, u.tenant_id, u.share_allowed,
      u.login_locked_until, u.login_failed_attempts, u.password_change_required,
      uta.role as tenant_role, uta.is_active as tenant_active
    FROM user_tenant_access uta
    JOIN users u ON u.id = uta.user_id
    WHERE uta.tenant_id = ${tenantId}
    ORDER BY u.created_at
  `);
  return (rows.rows as any[]).map((r) => ({
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    role: r.tenant_role || r.user_role,
    userType: r.user_type === 'client' ? 'client' : 'staff',
    // U-297: an AI connection (agent user); userType stays 'staff' for older clients.
    isAgent: r.user_type === 'agent',
    isActive: r.tenant_active && r.user_active,
    tenantActive: r.tenant_active,
    isSuperAdmin: r.is_super_admin,
    lastLoginAt: r.last_login_at,
    createdAt: r.created_at,
    isHomeTenant: r.tenant_id === tenantId,
    // Peer screen share per-user override (D9); null = inherit tenant.
    shareAllowed: r.share_allowed ?? null,
    // Login lockout. Any non-null login_locked_until means locked for a
    // regular user — the timestamp is not a countdown, because auto-unlock
    // was removed (see login()); only an explicit admin unlock clears it.
    isLocked: !!r.login_locked_until,
    loginFailedAttempts: r.login_failed_attempts ?? 0,
    // Must choose a new password at the next sign-in (U-230).
    passwordChangeRequired: r.password_change_required === true,
  }));
}

/**
 * Clear a login lockout for a user in THIS tenant. Same effect as the
 * super-admin `adminService.unlockUser`, but scoped: the target must have
 * access to the caller's tenant, so an owner can only unlock their own
 * team. Safe to call on a user who isn't locked (it also clears the
 * failed-attempt counter).
 */
export async function unlockUserForTenant(tenantId: string, userId: string, actingUserId?: string) {
  const access = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)),
  });
  if (!access) throw AppError.notFound('User access not found');

  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.notFound('User not found');

  const wasLocked = !!user.loginLockedUntil;
  await db
    .update(users)
    .set({ loginFailedAttempts: 0, loginLockedUntil: null, updatedAt: new Date() })
    .where(eq(users.id, userId));
  await auditLog(
    tenantId,
    'update',
    'user_login_unlocked',
    userId,
    { failedAttempts: user.loginFailedAttempts || 0, wasLocked },
    { failedAttempts: 0, wasLocked: false, email: user.email },
    actingUserId,
  );
  return { unlocked: true, wasLocked, email: user.email };
}

/**
 * An Admin sets a temporary password for another user of this tenant (U-230,
 * temp-password-v1; the route is desktop only). 64 random bits, returned
 * once and never stored or logged; the user must change it at the next
 * sign-in (password_change_required). Clears the lockout and ends every
 * session of the target. Refused (403) for yourself, for a user without
 * access to this tenant, and for a super admin.
 */
export async function setTemporaryPassword(
  tenantId: string,
  userId: string,
  actingUserId: string,
): Promise<{ temporaryPassword: string }> {
  if (userId === actingUserId) {
    throw AppError.forbidden('Use Change password for your own account', 'CANNOT_TARGET_SELF');
  }
  const access = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)),
  });
  if (!access) throw AppError.forbidden('This person is not on this company\'s team', 'USER_NOT_IN_TENANT');
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw AppError.forbidden('This person is not on this company\'s team', 'USER_NOT_IN_TENANT');
  if (user.isSuperAdmin) {
    throw AppError.forbidden('The main Admin resets their password with the recovery key', 'SUPER_ADMIN_TARGET');
  }
  if (user.userType === 'agent') {
    throw AppError.badRequest('An AI connection has no password. Remove the connection instead.', 'AGENT_USER');
  }
  const temporaryPassword = crypto.randomBytes(8).toString('hex');
  const passwordHash = await bcrypt.hash(temporaryPassword, env.BCRYPT_ROUNDS);
  const ended = await db.transaction(async (tx) => {
    await tx.update(users).set({
      passwordHash, passwordChangeRequired: true, loginFailedAttempts: 0, loginLockedUntil: null, updatedAt: new Date(),
    }).where(eq(users.id, userId));
    const gone = await passwordChangedInTx(tx, userId);
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    // Security review S3: a reset ends every way in, API keys included.
    await tx.update(apiKeys).set({ isActive: false }).where(and(eq(apiKeys.userId, userId), eq(apiKeys.isActive, true)));
    return gone;
  });
  await auditLog(tenantId, 'update', 'user_temporary_password', userId, null,
    { passwordChangeRequired: true, sessionsRevoked: true, apiKeysRevoked: true, lockoutCleared: true, ...ended }, actingUserId);
  return { temporaryPassword };
}

/**
 * What switching a person's access to one client off must also end: their
 * sessions bound to that client (and, when it is their home client, old
 * sessions with no stored client, which refresh into home) and the API keys
 * they made for it. Run inside the transaction that flips the access row.
 * A revoked key stays revoked if access is later switched back on.
 *
 * Desktop: every session of theirs, since a sign-in there is for all of the
 * person's companies.
 */
export async function endTenantAccessInTx(
  tx: DbOrTx,
  tenantId: string,
  userId: string,
): Promise<{ sessionsEnded: number; apiKeysRevoked: number }> {
  const [target] = await tx.select({ homeTenantId: users.tenantId }).from(users).where(eq(users.id, userId)).limit(1);
  const all = await endSessionsInTx(tx, userId);
  const ended = all ?? (await tx.delete(sessions)
    .where(and(
      eq(sessions.userId, userId),
      target?.homeTenantId === tenantId
        ? sql`(${sessions.tenantId} = ${tenantId} OR ${sessions.tenantId} IS NULL)`
        : eq(sessions.tenantId, tenantId),
    ))
    .returning({ id: sessions.id })).length;
  const revoked = await tx.update(apiKeys)
    .set({ isActive: false })
    .where(and(eq(apiKeys.userId, userId), eq(apiKeys.tenantId, tenantId), eq(apiKeys.isActive, true)))
    .returning({ id: apiKeys.id });
  return { sessionsEnded: ended, apiKeysRevoked: revoked.length };
}

/**
 * Team > Deactivate: switches the person's access to this client off, ends
 * their sessions in it, revokes the API keys they made for it and audits.
 * Every sign-in path and the token refresh then refuse this client
 * (`resolveSignInContext`). An access token already issued can still be used
 * until it expires (JWT_ACCESS_EXPIRY, 15 minutes by default); on the desktop
 * it ends with its session.
 */
export async function deactivateUser(tenantId: string, userId: string, actingUserId?: string) {
  if (actingUserId && actingUserId === userId) {
    throw AppError.badRequest('You cannot deactivate your own access', 'CANNOT_DEACTIVATE_SELF');
  }
  const access = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)),
  });
  if (!access) throw AppError.notFound('User access not found');
  await assertMayChangeRights(db, userId, actingUserId);
  if (access.role === 'owner') throw AppError.badRequest('Cannot deactivate the owner');

  const ended = await db.transaction(async (tx) => {
    await lockUserRow(tx, userId);
    await tx.update(userTenantAccess).set({ isActive: false })
      .where(and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)));
    return endTenantAccessInTx(tx, tenantId, userId);
  });
  clearAccessCache();
  await auditLog(tenantId, 'update', 'user_tenant_access', userId,
    { isActive: access.isActive },
    { isActive: false, sessionsEnded: ended.sessionsEnded, apiKeysRevoked: ended.apiKeysRevoked },
    actingUserId);
}

export async function reactivateUser(tenantId: string, userId: string, actingUserId?: string) {
  const access = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)),
  });
  if (!access) throw AppError.notFound('User access not found');
  await db.update(userTenantAccess).set({ isActive: true })
    .where(and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)));
  clearAccessCache();
  await auditLog(tenantId, 'update', 'user_tenant_access', userId,
    { isActive: access.isActive }, { isActive: true }, actingUserId);
}

// Edit a team member's display name, login email, and/or tenant role.
// Scoped to the caller's tenant: the target must have access to this
// tenant, so an owner can't rename a user in someone else's book. Email is
// the login identity, so a change is rejected if it collides with any
// other account.
//
// Role semantics: the effective role for this tenant is
// user_tenant_access.role falling back to users.role (see listTenantUsers
// and refresh()), so a role change always writes the UTA row — and writes
// users.role only when this tenant is the user's HOME tenant. Touching
// users.role from a non-home tenant would let any client's owner clobber
// an accountant's role everywhere else. No sessions are revoked: refresh()
// re-derives the role from the DB, so the change lands within one access-
// token lifetime.
export async function updateUser(
  tenantId: string,
  userId: string,
  input: { email?: string; displayName?: string; role?: 'owner' | 'accountant' | 'bookkeeper' | 'readonly' },
  actorUserId?: string,
): Promise<typeof users.$inferSelect> {
  const access = await db.query.userTenantAccess.findFirst({
    where: and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)),
  });
  if (!access) throw AppError.notFound('User access not found');

  const target = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!target) throw AppError.notFound('User not found');

  const updates: Partial<typeof users.$inferInsert> = {};

  // The Team page echoes the current email + displayName with every edit
  // (including role-only edits), so only a value that actually CHANGES
  // counts as an identity edit — otherwise a role change on a non-home
  // user (a firm accountant edited from a client tenant) would be refused
  // by the home-tenant gate below.
  if (input.displayName !== undefined && input.displayName !== target.displayName) {
    updates.displayName = input.displayName;
  }

  if (input.email !== undefined) {
    const email = normalizeEmail(input.email);
    if (email !== target.email) {
      const clash = await db.query.users.findFirst({ where: eq(users.email, email) });
      if (clash && clash.id !== userId) {
        throw AppError.conflict('That email is already in use by another user');
      }
      updates.email = email;
    }
  }

  // Identity fields (email, displayName) live on the global users row and
  // are only editable from the user's HOME tenant. A user who merely has
  // access to this tenant (a firm accountant, a super-admin, an owner of
  // another business) is managed where their account was created — a
  // non-home owner rewriting the email and then triggering a reset mail
  // is a full cross-tenant account takeover. Super-admin identity is
  // never editable through the tenant Team surface at all.
  if (updates.email !== undefined || updates.displayName !== undefined) {
    if (target.isSuperAdmin) {
      throw AppError.forbidden('This account is managed by a system administrator', 'USER_MANAGED_ELSEWHERE');
    }
    if (target.tenantId !== tenantId) {
      throw AppError.forbidden('Only the user\'s home company can change their email or name', 'USER_MANAGED_ELSEWHERE');
    }
  }

  let roleChange: { before: string; after: string } | null = null;
  if (input.role !== undefined) {
    if (actorUserId && userId === actorUserId) {
      throw AppError.badRequest('You cannot change your own role', 'CANNOT_CHANGE_OWN_ROLE');
    }
    // A11 security review 2 (M6): an AI connection is never an owner.
    if (input.role === 'owner' && target.userType === 'agent') {
      throw AppError.badRequest('An AI connection cannot be an owner. Choose Accountant, Bookkeeper or View only.', 'AGENT_ROLE_OWNER');
    }

    const effectiveRole = access.role || target.role;
    if (effectiveRole !== input.role) {
      await assertMayChangeRights(db, userId, actorUserId);
      if (effectiveRole === 'owner' && input.role !== 'owner') {
        // Demoting an owner is allowed only while another active owner
        // remains, so a tenant can never end up ownerless.
        const others = await db.execute(sql`
          SELECT 1
          FROM user_tenant_access uta
          JOIN users u ON u.id = uta.user_id
          WHERE uta.tenant_id = ${tenantId}
            AND uta.user_id != ${userId}
            AND uta.is_active = true
            AND u.is_active = true
            AND u.user_type <> 'agent'
            AND COALESCE(uta.role, u.role) = 'owner'
          LIMIT 1
        `);
        if (others.rows.length === 0) {
          throw AppError.badRequest('Cannot demote the only owner of this company', 'CANNOT_DEMOTE_LAST_OWNER');
        }
      }
      roleChange = { before: effectiveRole, after: input.role };
    }
  }

  if (Object.keys(updates).length === 0 && !roleChange) {
    return target;
  }

  const isHomeTenant = target.tenantId === tenantId;
  const updated = await db.transaction(async (tx) => {
    if (roleChange) {
      await tx.update(userTenantAccess).set({ role: roleChange.after })
        .where(and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.tenantId, tenantId)));
      if (isHomeTenant) {
        updates.role = roleChange.after;
      }
    }
    if (Object.keys(updates).length === 0) return target;
    const [row] = await tx.update(users).set(updates).where(eq(users.id, userId)).returning();
    if (!row) throw AppError.notFound('User not found');
    return row;
  });

  await auditLog(tenantId, 'update', 'user', userId, null, { email: updated.email, displayName: updated.displayName }, actorUserId);
  if (roleChange) {
    await auditLog(tenantId, 'update', 'user_role', userId, { role: roleChange.before }, { role: roleChange.after }, actorUserId);
  }
  return updated;
}

export async function getMe(userId: string): Promise<typeof users.$inferSelect> {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
  });

  if (!user) {
    throw AppError.notFound('User not found');
  }

  return user;
}
