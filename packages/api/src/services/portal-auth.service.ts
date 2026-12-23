// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'node:crypto';
import { createMailTransport } from '../utils/mail-transport.js';
import { and, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { PASSWORD_MIN_LENGTH, PASSWORD_MIN_MESSAGE } from '@kis-books/shared';
import {
  portalContacts,
  portalContactCompanies,
  portalMagicLinks,
  portalContactSessions,
  portalPasswords,
  portalSettingsPerPractice,
  previewSessions,
  companies,
  tenants,
} from '../db/schema/index.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { getSmtpSettings } from './admin.service.js';
import { buildFrom } from './system-email.service.js';
import { auditLog } from '../middleware/audit.js';
import {
  findOrCreateIdentity,
  getIdentityByEmail,
  isLinkingEnabled,
  linkContactToIdentity,
  clearIdentityLock,
  verifyPassword as verifyIdentityPassword,
} from './portal-identity.service.js';
import { escapeHtml } from '../utils/html-escape.js';
import { normalizePhone } from './sms-suppression.service.js';

// VIBE_MYBOOKS_PRACTICE_BUILD_PLAN Phase 9 — magic-link auth +
// portal session lifecycle. Distinct from staff JWT auth.

const MAGIC_LINK_TTL_MIN = 15;
const SESSION_TTL_HOURS = 24;
const RATE_LIMIT_PER_HOUR = 5;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The client this portal contact belongs to — every client is a tenant. */
async function tenantName(tenantId: string): Promise<string> {
  const row = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
  return row?.name ?? '';
}

async function ensureSmtpTransport(): Promise<{
  send: (to: string, subject: string, html: string, text: string) => Promise<void>;
  from: string | { name: string; address: string };
  isStub: boolean;
}> {
  const smtp = await getSmtpSettings();
  // Honor the configured From display name (same buildFrom as system
  // emails) — portal mail previously showed a bare address.
  const from = buildFrom(smtp.smtpFrom || 'noreply@example.com', smtp.smtpFromName || undefined);
  if (!smtp.smtpHost) {
    return {
      from,
      isStub: true,
      send: async (to, subject, _html, text) => {
        // No SMTP configured — log a preview so the dev operator can
        // see what would have been sent. The magic-link TOKEN must be
        // redacted: logging the full URL would let anyone with log
        // access sign in as the contact.
        // eslint-disable-next-line no-console
        console.log(
          JSON.stringify({
            ts: new Date().toISOString(),
            level: 'info',
            component: 'portal-mail-stub',
            event: 'send',
            to,
            subject,
            preview: text.slice(0, 400).replace(/token=[A-Za-z0-9_-]+/g, 'token=[redacted]'),
          }),
        );
      },
    };
  }
  const transport = createMailTransport({
    host: smtp.smtpHost,
    port: smtp.smtpPort,
    secure: smtp.smtpPort === 465,
    auth: smtp.smtpUser ? { user: smtp.smtpUser, pass: smtp.smtpPass } : undefined,
  });
  return {
    from,
    isStub: false,
    send: async (to, subject, html, text) => {
      await transport.sendMail({ from, to, subject, html, text });
    },
  };
}

// 9.2 — request a sign-in (link + 6-digit code).
//   - looks up the active portal_contact by email, or by mobile number
//   - rate limits to 5 requests per contact per hour
//   - invalidates prior unconsumed sign-ins for the contact
//   - delivers by the channel the person typed: an email address gets an
//     email; a mobile number gets an SMS (system SMS provider), falling back
//     to the contact's email when SMS can't be sent (no provider, the
//     number STOPped, or the send failed)
//
// Always returns ok: true regardless of whether the contact exists, to
// prevent enumeration. The action only happens when a real contact is found.

export type PortalLoginIdentifier = { kind: 'email'; value: string } | { kind: 'phone'; value: string };

/**
 * Classify what the person typed on the sign-in page. An "@" means email;
 * otherwise 10–15 digits (punctuation and a leading + allowed) is a mobile
 * number, normalized like the SMS suppression list (NANP "1" dropped).
 * Anything else is null.
 */
export function parseLoginIdentifier(raw: string): PortalLoginIdentifier | null {
  const v = raw.trim();
  if (!v) return null;
  if (v.includes('@')) {
    const email = normalizeEmail(v);
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 320 ? { kind: 'email', value: email } : null;
  }
  if (!/^\+?[\d\s().-]+$/.test(v)) return null;
  const digits = v.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  return { kind: 'phone', value: normalizePhone(v) };
}

type ContactRow = typeof portalContacts.$inferSelect;

/** Active contacts of a tenant whose stored phone normalizes to `phone`, most recently seen first. */
async function activeContactsByPhone(phone: string, tenantId?: string): Promise<ContactRow[]> {
  const rows = await db.select().from(portalContacts).where(and(
    eq(portalContacts.status, 'active'),
    isNotNull(portalContacts.phone),
    ...(tenantId ? [eq(portalContacts.tenantId, tenantId)] : []),
  ));
  return rows
    .filter((c) => !!c.phone && normalizePhone(c.phone) === phone)
    .sort((a, b) => (b.lastSeenAt?.getTime() ?? 0) - (a.lastSeenAt?.getTime() ?? 0));
}

/** Tenants with an active contact on this mobile number (one sign-in is sent per tenant). */
export async function resolveActiveContactTenantsByPhone(phone: string): Promise<string[]> {
  const normalized = normalizePhone(phone);
  if (!normalized) return [];
  return Array.from(new Set((await activeContactsByPhone(normalized)).map((c) => c.tenantId)));
}

function generateCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function codeHashFor(tokenHash: string, code: string): string {
  return sha256Hex(`${tokenHash}:${code}`);
}

/** SMS sender when the system provider is configured, else null. */
async function smsSender(): Promise<((to: string, body: string) => Promise<boolean>) | null> {
  const tfa = await import('./tfa-config.service.js');
  const raw = await tfa.getRawConfig();
  if (!raw?.smsProvider) return null;
  const { getSmsProvider } = await import('./sms-providers/index.js');
  let provider;
  try {
    provider = getSmsProvider(raw);
  } catch {
    return null;
  }
  return async (to, body) => (await provider.sendText(to, body)).success;
}

export async function requestPortalSignIn(args: {
  tenantId: string;
  identifier: PortalLoginIdentifier;
  baseUrl: string;
  ipAddress?: string;
}): Promise<{ ok: true; sent: boolean; viaStub: boolean; rateLimited?: boolean; channel?: 'email' | 'sms' }> {
  const { identifier } = args;
  const contact = identifier.kind === 'email'
    ? await db.query.portalContacts.findFirst({
      where: and(eq(portalContacts.tenantId, args.tenantId), eq(portalContacts.email, identifier.value)),
    })
    : (await activeContactsByPhone(identifier.value, args.tenantId))[0];
  if (!contact || contact.status !== 'active') return { ok: true, sent: false, viaStub: false };

  // Rate limit window: per-contact, last hour.
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recent = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(portalMagicLinks)
    .where(
      and(
        eq(portalMagicLinks.contactId, contact.id),
        sql`${portalMagicLinks.createdAt} >= ${oneHourAgo}`,
      ),
    );
  const recentCount = Number(recent[0]?.n ?? 0);
  if (recentCount >= RATE_LIMIT_PER_HOUR) {
    // Do NOT throw. A 429 that only fires for an existing active contact
    // is an enumeration oracle on the public request endpoint (unknown
    // identifiers can never hit this path) — and in the multi-tenancy loop
    // a throw aborts remaining tenancies mid-way. Callers that can afford
    // to be honest (the staff-initiated send) check the flag and surface
    // their own 429.
    return { ok: true, sent: false, viaStub: false, rateLimited: true };
  }

  // Invalidate every prior unconsumed sign-in for this contact.
  await db
    .update(portalMagicLinks)
    .set({ invalidatedAt: new Date() })
    .where(
      and(
        eq(portalMagicLinks.contactId, contact.id),
        isNull(portalMagicLinks.consumedAt),
        isNull(portalMagicLinks.invalidatedAt),
      ),
    );

  // Channel: SMS only for a mobile number the system can text and that
  // has not STOPped; otherwise the contact's email.
  let sms: ((to: string, body: string) => Promise<boolean>) | null = null;
  if (identifier.kind === 'phone' && contact.phone) {
    const { isPhoneSuppressed } = await import('./sms-suppression.service.js');
    if (!(await isPhoneSuppressed(contact.phone))) sms = await smsSender();
  }

  const token = generateToken();
  const tokenHash = sha256Hex(token);
  const code = generateCode();
  const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MIN * 60 * 1000);
  const email = normalizeEmail(contact.email);

  const [row] = await db.insert(portalMagicLinks).values({
    tenantId: args.tenantId,
    contactId: contact.id,
    tokenHash,
    emailSentTo: email,
    ipAddress: args.ipAddress ?? null,
    expiresAt,
    codeHash: codeHashFor(tokenHash, code),
    sentVia: sms ? 'sms' : 'email',
    loginIdentifier: identifier.value,
  }).returning({ id: portalMagicLinks.id });

  const link = `${args.baseUrl.replace(/\/$/, '')}/portal/auth/verify?token=${encodeURIComponent(
    token,
  )}`;
  // WHICH portal this opens. The same address can be a contact of two
  // different clients, and asking from the front page sends one per
  // tenancy — the only difference that matters (whose books) must be in
  // the message. tenants.name IS the client here.
  const clientName = await tenantName(args.tenantId);
  const forClient = clientName ? ` for ${clientName}` : '';

  let sent = false;
  let viaStub = false;
  let channel: 'email' | 'sms' = 'email';
  if (sms && contact.phone) {
    channel = 'sms';
    const body = `${clientName ? `${clientName} portal` : 'Portal'} sign-in code: ${code}. Expires in ${MAGIC_LINK_TTL_MIN} min. Or tap to sign in: ${link}`;
    try {
      sent = await sms(contact.phone, body);
    } catch (err) {
      console.error(`[portal-auth] sign-in SMS send failed for contact ${contact.id}:`, err instanceof Error ? err.message : err);
    }
    if (!sent) {
      // Fall back to email so the person can still get in; the row now
      // records the channel that actually carried it.
      channel = 'email';
      await db.update(portalMagicLinks).set({ sentVia: 'email' }).where(eq(portalMagicLinks.id, row!.id));
    }
  }

  if (channel === 'email') {
    const greeting = contact.firstName ? `Hi ${contact.firstName},` : 'Hello,';
    const text = `${greeting}\n\nYour sign-in code${forClient} is ${code}. Enter it on the sign-in page, or use the link below. Both expire in ${MAGIC_LINK_TTL_MIN} minutes and work once.\n\n${link}\n\nIf you didn't request this, you can ignore this email.`;
    const html = `<p>${escapeHtml(greeting)}</p><p>Your sign-in code${clientName ? ` for <strong>${escapeHtml(clientName)}</strong>` : ''} is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px;font-family:monospace;margin:8px 0">${code}</p><p>Enter it on the sign-in page, or use the button below. Both expire in ${MAGIC_LINK_TTL_MIN} minutes and work once.</p><p><a href="${link}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 16px;text-decoration:none;border-radius:6px">Sign in to the portal</a></p><p>Or copy and paste this URL: <code>${link}</code></p><p style="color:#888;font-size:12px">If you didn't request this, you can ignore this email.</p>`;
    const mailer = await ensureSmtpTransport();
    viaStub = mailer.isStub;
    // Swallow send failures: an unhandled throw 500s the request, which
    // leaks contact existence and orphans the row. Log it; request always
    // looks the same to the caller.
    try {
      await mailer.send(email, `Your portal sign-in code${forClient}`, html, text);
      sent = true;
    } catch (err) {
      sent = false;
      console.error(`[portal-auth] sign-in email send failed for contact ${contact.id}:`, err instanceof Error ? err.message : err);
    }
  }

  await auditLog(
    args.tenantId,
    'create',
    'portal_magic_link',
    null,
    null,
    { contactId: contact.id, channel, requestedAs: identifier.kind, viaStub, sent },
  );

  // viaStub lets the staff-initiated send surface "SMTP isn't configured
  // — nothing was actually delivered". The PUBLIC request route must keep
  // ignoring it (it always answers a bare ok:true).
  return { ok: true, sent, viaStub, channel };
}

/** Email sign-in (the staff "send sign-in link" button and older callers). */
export async function requestMagicLink(args: {
  tenantId: string;
  email: string;
  baseUrl: string;
  ipAddress?: string;
}): Promise<{ ok: true; sent: boolean; viaStub: boolean; rateLimited?: boolean }> {
  const email = normalizeEmail(args.email);
  if (!email.includes('@')) return { ok: true, sent: false, viaStub: false };
  const { channel: _channel, ...out } = await requestPortalSignIn({
    tenantId: args.tenantId, identifier: { kind: 'email', value: email }, baseUrl: args.baseUrl, ipAddress: args.ipAddress,
  });
  return out;
}

// ── Invitation ────────────────────────────────────────────────────
//
// Creating a portal contact used to send NOTHING: the person was expected
// to find the portal on their own, or a staff member had to remember the
// per-contact "Email a portal sign-in link" button — whose link dies after
// 15 minutes, so it is a poor invitation to read an hour later. This is the
// welcome message: it says which practice invited them and what the portal
// is for, and carries a link that is good for a week.
//
// Same single-use token machinery as the sign-in link (issue, invalidate
// prior links, consume on use) with a longer TTL, and it shares the 5/hour
// per-contact limit so invite spam cannot lock a client out of their own
// login page without staff being told.
const INVITE_TTL_MIN = 7 * 24 * 60;

/**
 * What became of a portal invitation. `sent` / `viaStub` are as before
 * (`sent` is true for the console stub when `linkIfNotDelivered` is off).
 * portal-invite-link-v1 adds, in the shape the bank connection invite uses
 * (bank-invite-link-v1): `delivered` (a real email went out), `channels`
 * (only real deliveries), `notConfigured`, and `link`.
 */
export interface PortalInviteResult {
  sent: boolean;
  viaStub: boolean;
  rateLimited: boolean;
  expiresAt: Date | null;
  delivered: boolean;
  channels: Array<'email'>;
  notConfigured?: Array<'email'>;
  /**
   * Only with `linkIfNotDelivered`, and only when no mail server is set up:
   * the contact's invitation link, for the caller to pass on by hand. Shown
   * once; not stored (the table keeps its SHA-256 hash), not logged, not
   * audited (the audit row says `linkShown: true`).
   */
  link?: string;
}

export async function sendPortalInvite(args: {
  tenantId: string;
  contactId: string;
  baseUrl: string;
  ipAddress?: string;
  actorUserId?: string;
  /**
   * Owner decision 2026-12-22 (portal-invite-link-v1): with NO mail server
   * set up, do not pretend to send. Nothing is composed or logged (the
   * console stub is not called); the invitation link is made as usual and
   * handed back in `link`. With a mail server set up this option changes
   * nothing and there is never a `link`, whether or not the send worked.
   * Only the staff routes pass it.
   */
  linkIfNotDelivered?: boolean;
}): Promise<PortalInviteResult> {
  const contact = await db.query.portalContacts.findFirst({
    where: and(eq(portalContacts.tenantId, args.tenantId), eq(portalContacts.id, args.contactId)),
  });
  if (!contact) throw AppError.notFound('Portal contact not found');
  if (contact.status !== 'active') {
    throw AppError.badRequest('Contact must be active to receive an invitation');
  }

  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recent = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(portalMagicLinks)
    .where(and(
      eq(portalMagicLinks.contactId, contact.id),
      sql`${portalMagicLinks.createdAt} >= ${oneHourAgo}`,
    ));
  if (Number(recent[0]?.n ?? 0) >= RATE_LIMIT_PER_HOUR) {
    return { sent: false, viaStub: false, rateLimited: true, expiresAt: null, delivered: false, channels: [] };
  }

  await db
    .update(portalMagicLinks)
    .set({ invalidatedAt: new Date() })
    .where(and(
      eq(portalMagicLinks.contactId, contact.id),
      isNull(portalMagicLinks.consumedAt),
      isNull(portalMagicLinks.invalidatedAt),
    ));

  const token = generateToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MIN * 60 * 1000);
  await db.insert(portalMagicLinks).values({
    tenantId: args.tenantId,
    contactId: contact.id,
    tokenHash: sha256Hex(token),
    emailSentTo: contact.email,
    ipAddress: args.ipAddress ?? null,
    expiresAt,
  });

  // Dynamic import: portal-reminders owns the shared portal-mail helpers and
  // pulls in the whole reminder stack, which has no business loading on the
  // auth path unless an invite is actually being sent.
  const reminders = await import('./portal-reminders.service.js');
  const base = args.baseUrl.replace(/\/$/, '');
  const firmName = await reminders.resolveFirmName(args.tenantId);
  const clientName = await tenantName(args.tenantId);
  const link = `${base}/portal/auth/verify?token=${encodeURIComponent(token)}`;
  const loginLink = await reminders.portalLoginLink(base, args.tenantId);
  const who = firmName || 'Your bookkeeper';
  // Name the client too: someone invited to two of the firm's clients gets
  // two of these, and "which books is this one?" is the whole question.
  // On an appliance install the firm IS the client, so don't say it twice.
  const forClient = clientName && clientName !== who ? ` for ${clientName}` : '';
  const greeting = contact.firstName ? `Hi ${contact.firstName},` : 'Hello,';

  const text =
    `${greeting}\n\n` +
    `${who} has set up a secure client portal${forClient} for you. It is where you can see what they need from ` +
    `you — questions, documents they have asked for, and transactions only you can explain — and ` +
    `where you can send receipts and see your reports.\n\n` +
    `Get started here (the link works for 7 days and can be used once):\n${link}\n\n` +
    `After that, go to ${loginLink} and we will email you a fresh sign-in link. There is no ` +
    `password to remember.\n\n` +
    `${who}`;
  const html =
    `<p>${escapeHtml(greeting)}</p>` +
    `<p><strong>${escapeHtml(who)}</strong> has set up a secure client portal${escapeHtml(forClient)} for you. It is where you can see ` +
    `what they need from you — questions, documents they have asked for, and transactions only you ` +
    `can explain — and where you can send receipts and see your reports.</p>` +
    `<p><a href="${link}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 16px;text-decoration:none;border-radius:6px">Get started</a></p>` +
    `<p style="color:#555;font-size:13px">The button works for 7 days and can be used once. After that, go to ` +
    `<a href="${loginLink}">${escapeHtml(loginLink)}</a> and we will email you a fresh sign-in link — ` +
    `there is no password to remember.</p>` +
    `<p style="color:#888;font-size:12px">${escapeHtml(who)}</p>`;

  const mailer = await ensureSmtpTransport();

  // No mail server and the caller asked for the link instead: nothing is
  // sent, composed for sending, or logged. The link goes back to the caller
  // once; the audit row records that it was shown, never the link.
  if (mailer.isStub && args.linkIfNotDelivered) {
    await auditLog(
      args.tenantId,
      'create',
      'portal_invite',
      contact.id,
      null,
      { contactId: contact.id, email: contact.email, sent: false, viaStub: true, expiresAt, delivered: false, linkShown: true },
      args.actorUserId,
    );
    return {
      sent: false, viaStub: true, rateLimited: false, expiresAt,
      delivered: false, channels: [], notConfigured: ['email'], link,
    };
  }

  let sent = true;
  try {
    await mailer.send(
      contact.email,
      forClient ? `${who} has invited you to the portal${forClient}` : `${who} has invited you to your client portal`,
      html,
      text,
    );
  } catch (err) {
    sent = false;
    // eslint-disable-next-line no-console
    console.error(
      `[portal-auth] invite email send failed for contact ${contact.id}:`,
      err instanceof Error ? err.message : err,
    );
  }

  await auditLog(
    args.tenantId,
    'create',
    'portal_invite',
    contact.id,
    null,
    { contactId: contact.id, email: contact.email, sent, viaStub: mailer.isStub, expiresAt },
    args.actorUserId,
  );

  const delivered = sent && !mailer.isStub;
  return {
    sent, viaStub: mailer.isStub, rateLimited: false, expiresAt,
    delivered, channels: delivered ? ['email'] : [],
    ...(mailer.isStub ? { notConfigured: ['email' as const] } : {}),
  };
}

export interface VerifiedSession {
  sessionToken: string;
  contactId: string;
  tenantId: string;
  expiresAt: Date;
  // List of company ids the contact is linked to. The portal UI uses
  // this to render the company switcher.
  companies: Array<{ companyId: string; companyName: string; role: string }>;
}

// 9.3 — verify a sign-in link, mint session.
export async function verifyMagicLink(args: {
  token: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<VerifiedSession> {
  const tokenHash = sha256Hex(args.token);
  const link = await db.query.portalMagicLinks.findFirst({
    where: eq(portalMagicLinks.tokenHash, tokenHash),
  });
  if (!link) throw AppError.unauthorized('Invalid or expired sign-in link', 'BAD_TOKEN');
  if (link.consumedAt) throw AppError.unauthorized('This link has already been used', 'TOKEN_USED');
  if (link.invalidatedAt) throw AppError.unauthorized('This link is no longer valid', 'TOKEN_INVALIDATED');
  if (link.expiresAt.getTime() < Date.now()) {
    throw AppError.unauthorized('This sign-in link has expired', 'TOKEN_EXPIRED');
  }
  return mintSessionFromLink(link, args);
}

const MAX_CODE_ATTEMPTS = 5;

/**
 * 9.3b — sign in with the 6-digit code. The code is checked against the
 * live sign-ins issued to what the person typed (email or mobile number),
 * across tenants: a person on several tenants got one code per tenant, and
 * the code they enter picks the tenant. Every wrong code counts against
 * each of those sign-ins; at 5 they stop accepting codes (the link in the
 * same message still works until it expires).
 */
export async function verifyLoginCode(args: {
  identifier: PortalLoginIdentifier;
  code: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<VerifiedSession> {
  const bad = () => AppError.unauthorized('That code is not valid or has expired. Request a new one.', 'BAD_CODE');
  if (!/^\d{6}$/.test(args.code)) throw bad();
  const live = await db.select().from(portalMagicLinks).where(and(
    eq(portalMagicLinks.loginIdentifier, args.identifier.value),
    isNull(portalMagicLinks.consumedAt),
    isNull(portalMagicLinks.invalidatedAt),
    isNotNull(portalMagicLinks.codeHash),
    sql`${portalMagicLinks.expiresAt} > now()`,
    sql`${portalMagicLinks.codeAttempts} < ${MAX_CODE_ATTEMPTS}`,
  ));
  const hit = live.find((l) => l.codeHash === codeHashFor(l.tokenHash, args.code));
  if (!hit) {
    if (live.length) {
      await db.update(portalMagicLinks)
        .set({ codeAttempts: sql`${portalMagicLinks.codeAttempts} + 1` })
        .where(inArray(portalMagicLinks.id, live.map((l) => l.id)));
    }
    throw bad();
  }
  return mintSessionFromLink(hit, args);
}

async function mintSessionFromLink(
  link: typeof portalMagicLinks.$inferSelect,
  args: { ipAddress?: string; userAgent?: string },
): Promise<VerifiedSession> {
  const contact = await db.query.portalContacts.findFirst({
    where: eq(portalContacts.id, link.contactId),
  });
  if (!contact || contact.status !== 'active') {
    throw AppError.unauthorized('Account is not active', 'CONTACT_INACTIVE');
  }

  const sessionToken = generateToken();
  const sessionHash = sha256Hex(sessionToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 60 * 60 * 1000);

  return db.transaction(async (tx) => {
    // Mark the link consumed atomically with the session insert; the
    // guard makes a racing second use of the same link/code lose.
    const claimed = await tx
      .update(portalMagicLinks)
      .set({ consumedAt: new Date() })
      .where(and(eq(portalMagicLinks.id, link.id), isNull(portalMagicLinks.consumedAt)))
      .returning({ id: portalMagicLinks.id });
    if (!claimed.length) throw AppError.unauthorized('This link has already been used', 'TOKEN_USED');

    await tx.insert(portalContactSessions).values({
      tenantId: link.tenantId,
      contactId: contact.id,
      // PORTAL_IDENTITY_LINKING_V1 — a magic-link login on a contact
      // that already has identity_id (set by setPassword in some
      // earlier session, or by auto-link on invite) propagates that
      // identity into the new session so the switcher works without
      // a re-login. Unlinked contacts leave this null and the
      // switcher hides.
      identityId: isLinkingEnabled() ? contact.identityId ?? null : null,
      tokenHash: sessionHash,
      // The address whose control was proved to mint this session (0182).
      // A sign-in delivered by SMS proves the phone, not the email, so it
      // records none — the email-based tenant switcher stays closed to it.
      verifiedEmail: link.sentVia === 'sms' ? null : normalizeEmail(contact.email),
      expiresAt,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
    });

    // Update last_seen on the contact (live tracking — not preview).
    await tx
      .update(portalContacts)
      .set({ lastSeenAt: new Date() })
      .where(eq(portalContacts.id, contact.id));

    const cos = await tx
      .select({
        companyId: portalContactCompanies.companyId,
        companyName: companies.businessName,
        role: portalContactCompanies.role,
      })
      .from(portalContactCompanies)
      .innerJoin(companies, eq(portalContactCompanies.companyId, companies.id))
      .where(eq(portalContactCompanies.contactId, contact.id));

    return {
      sessionToken,
      contactId: contact.id,
      tenantId: link.tenantId,
      expiresAt,
      companies: cos,
    };
  });
}

// 9.4 — set or rotate a password. Bcrypt cost factor 12 to match
// the staff users table.
const BCRYPT_COST = 12;

export async function setPassword(contactId: string, password: string): Promise<void> {
  if (!password || password.length < PASSWORD_MIN_LENGTH) {
    throw AppError.badRequest(PASSWORD_MIN_MESSAGE, 'WEAK_PASSWORD');
  }
  const hash = await bcrypt.hash(password, BCRYPT_COST);

  // Always write the legacy per-contact row first. This is the source
  // of truth for unlinked contacts and the fallback that survives an
  // un-flagging of PORTAL_IDENTITY_LINKING_V1 — without it, flipping
  // the flag off would leave linked contacts without a usable password.
  await db
    .insert(portalPasswords)
    .values({ contactId, bcryptHash: hash, active: true })
    .onConflictDoUpdate({
      target: portalPasswords.contactId,
      // A password (re)set — reached only through a verified magic link
      // or staff action — is the unlock path for the legacy lockout.
      set: { bcryptHash: hash, setAt: new Date(), active: true, failedLoginAttempts: 0, lockedUntil: null },
    });

  // PORTAL_IDENTITY_LINKING_V1 — promote (or bind to) a master
  // identity. The caller is in the "set my password" flow which is
  // reached only via a verified magic link, so we mark
  // email_verified_at on identity creation.
  if (!isLinkingEnabled()) return;

  const contact = await db.query.portalContacts.findFirst({
    where: eq(portalContacts.id, contactId),
  });
  if (!contact) return;

  const existing = await getIdentityByEmail(contact.email);
  if (existing) {
    // Identity exists — bind the contact, but DO NOT overwrite the
    // identity's password. A user setting a password at firm B should
    // not silently rotate their firm-A credential. The legacy
    // portal_passwords row written above is what their new password
    // call uses against firm B only.
    //
    // Future enhancement: surface a UI hint "you already have an
    // account; use that password to sign in here" — covered in a
    // follow-up plan.
    if (contact.identityId !== existing.id) {
      await linkContactToIdentity(contactId, existing.id);
    }
    // The caller proved control of this email (magic link / staff action),
    // which is exactly what the identity's timed lock protects — clear the
    // lock counters (never the hash) so a locked-out client isn't stuck
    // waiting out the window after re-verifying their email.
    await clearIdentityLock(existing.id);
    return;
  }

  // No identity yet — mint one with this password and bind the
  // contact.
  const identity = await findOrCreateIdentity({
    email: contact.email,
    bcryptHash: hash,
    emailVerified: true,
  });
  if (contact.identityId !== identity.id) {
    await linkContactToIdentity(contactId, identity.id);
  }
}

// bcrypt of an empty string at cost 12 — timing equalizer for the
// contact-missing / no-password branches (same trick as auth.service).
const PORTAL_DUMMY_HASH = '$2b$12$CwTycUXWue0Thq9StjUM0uJ8lGwkE1dKtDSpFQNshLQ4uMRGjB3sC';
const PORTAL_MAX_LOGIN_ATTEMPTS = 5;
// Portal locks are TIMED, not admin-unlock: unlike staff users there is no
// staff-side "unlock portal contact" action, so a sentinel lock would let
// anyone who knows a client's email disable that client's password login
// permanently with five POSTs. 30 minutes matches the super-admin policy in
// auth.service.ts; the magic-link path stays available throughout, and a
// verified magic-link set-password clears the lock immediately.
export const PORTAL_LOCK_MINUTES = 30;
export const PORTAL_LOCKED_MESSAGE = `This account is temporarily locked after too many failed sign-in attempts. Try again in ${PORTAL_LOCK_MINUTES} minutes, or sign in with an email link.`;

export async function loginWithPassword(args: {
  tenantId: string;
  email: string;
  password: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<VerifiedSession> {
  const email = normalizeEmail(args.email);
  const contact = await db.query.portalContacts.findFirst({
    where: and(eq(portalContacts.tenantId, args.tenantId), eq(portalContacts.email, email)),
  });
  // Uniform failure — same code, same message, and the same bcrypt cost —
  // for "no such contact", "inactive", "no password set" and "wrong
  // password", so neither the response nor its timing says which.
  if (!contact || contact.status !== 'active') {
    await bcrypt.compare(args.password, PORTAL_DUMMY_HASH);
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDS');
  }

  // PORTAL_IDENTITY_LINKING_V1 — when the contact is linked to a
  // master identity, authenticate against the identity's hash and
  // lockout counter. Identity-side bookkeeping (failed attempts,
  // locked_until, last_login_at) is owned by verifyIdentityPassword.
  // Legacy unlinked contacts still authenticate against the
  // per-contact portal_passwords row; un-flagging the feature reverts
  // every linked contact back to that path because setPassword keeps
  // both hashes in sync.
  let authedViaIdentity = false;
  if (isLinkingEnabled() && contact.identityId) {
    const identityRow = await verifyIdentityPassword(contact.identityId, args.password);
    if (!identityRow) {
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDS');
    }
    authedViaIdentity = true;
  } else {
    const pw = await db.query.portalPasswords.findFirst({
      where: eq(portalPasswords.contactId, contact.id),
    });
    if (!pw || !pw.active) {
      await bcrypt.compare(args.password, PORTAL_DUMMY_HASH);
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDS');
    }
    // Per-contact lockout (migration 0156) — mirrors the identity path:
    // MAX failures → TIMED lock (PORTAL_LOCK_MINUTES); setPassword via a
    // verified magic link resets both columns early.
    const ok = await bcrypt.compare(args.password, pw.bcryptHash);
    if (pw.lockedUntil && pw.lockedUntil.getTime() > Date.now()) {
      // Locked accounts fail closed regardless of the password; the
      // legitimate owner learns why only with the correct password.
      if (ok) throw AppError.forbidden(PORTAL_LOCKED_MESSAGE, 'ACCOUNT_LOCKED');
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDS');
    }
    if (!ok) {
      // Atomic increment (a parallel burst must not collapse into one
      // count); an expired lock restarts the count from 1.
      const [bumped] = await db.update(portalPasswords)
        .set({
          failedLoginAttempts: sql`CASE WHEN ${portalPasswords.lockedUntil} IS NOT NULL AND ${portalPasswords.lockedUntil} <= now() THEN 1 ELSE ${portalPasswords.failedLoginAttempts} + 1 END`,
        })
        .where(eq(portalPasswords.contactId, contact.id))
        .returning({ attempts: portalPasswords.failedLoginAttempts });
      if ((bumped?.attempts ?? 0) >= PORTAL_MAX_LOGIN_ATTEMPTS) {
        await db.update(portalPasswords)
          .set({ lockedUntil: new Date(Date.now() + PORTAL_LOCK_MINUTES * 60_000) })
          .where(eq(portalPasswords.contactId, contact.id));
      }
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDS');
    }
    if (pw.failedLoginAttempts > 0 || pw.lockedUntil) {
      await db.update(portalPasswords).set({ failedLoginAttempts: 0, lockedUntil: null }).where(eq(portalPasswords.contactId, contact.id));
    }
  }

  const sessionToken = generateToken();
  const sessionHash = sha256Hex(sessionToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 60 * 60 * 1000);

  return db.transaction(async (tx) => {
    await tx.insert(portalContactSessions).values({
      tenantId: contact.tenantId,
      contactId: contact.id,
      // Stamp the session with identity_id when we authed via the
      // identity row. The switcher's /switch endpoint requires this
      // to be non-null; a null identityId session means the contact
      // is unlinked and the switcher hides itself in the UI.
      identityId: authedViaIdentity ? contact.identityId : null,
      tokenHash: sessionHash,
      // The address whose control was proved to mint this session (0182).
      verifiedEmail: normalizeEmail(contact.email),
      expiresAt,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
    });
    await tx
      .update(portalContacts)
      .set({ lastSeenAt: new Date() })
      .where(eq(portalContacts.id, contact.id));
    const cos = await tx
      .select({
        companyId: portalContactCompanies.companyId,
        companyName: companies.businessName,
        role: portalContactCompanies.role,
      })
      .from(portalContactCompanies)
      .innerJoin(companies, eq(portalContactCompanies.companyId, companies.id))
      .where(eq(portalContactCompanies.contactId, contact.id));
    return {
      sessionToken,
      contactId: contact.id,
      tenantId: contact.tenantId,
      expiresAt,
      companies: cos,
    };
  });
}

// 9.9 — middleware-friendly session resolver. Returns the contact
// payload or throws Unauthorized. Updates last_activity_at.
export async function resolveSession(sessionToken: string): Promise<{
  sessionId: string;
  contactId: string;
  tenantId: string;
  // PORTAL_IDENTITY_LINKING_V1 — non-null when the session was
  // minted for a linked contact. /portal/auth/switch requires this
  // to be present; the switcher in the UI hides itself otherwise.
  identityId: string | null;
  /** The address this session was minted against (migration 0182). */
  verifiedEmail: string | null;
  expiresAt: Date;
  contact: {
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
  };
}> {
  if (!sessionToken) throw AppError.unauthorized('No portal session', 'NO_SESSION');
  const hash = sha256Hex(sessionToken);
  const session = await db.query.portalContactSessions.findFirst({
    where: eq(portalContactSessions.tokenHash, hash),
  });
  if (!session) throw AppError.unauthorized('Portal session not found', 'NO_SESSION');
  if (session.expiresAt.getTime() < Date.now()) {
    throw AppError.unauthorized('Portal session expired', 'SESSION_EXPIRED');
  }

  // Idle timeout: 30 min since last activity.
  const idleMs = Date.now() - session.lastActivityAt.getTime();
  if (idleMs > 30 * 60 * 1000) {
    throw AppError.unauthorized('Portal session idle — please sign in again', 'SESSION_IDLE');
  }

  const contact = await db.query.portalContacts.findFirst({
    where: eq(portalContacts.id, session.contactId),
  });
  if (!contact || contact.status !== 'active') {
    throw AppError.unauthorized('Account is not active', 'CONTACT_INACTIVE');
  }

  // Touch last_activity_at — best-effort, swallow concurrent errors.
  await db
    .update(portalContactSessions)
    .set({ lastActivityAt: new Date() })
    .where(eq(portalContactSessions.id, session.id));

  return {
    sessionId: session.id,
    contactId: session.contactId,
    tenantId: session.tenantId,
    identityId: session.identityId ?? null,
    verifiedEmail: session.verifiedEmail ?? null,
    expiresAt: session.expiresAt,
    contact: {
      id: contact.id,
      email: contact.email,
      firstName: contact.firstName,
      lastName: contact.lastName,
    },
  };
}

/**
 * PORTAL_IDENTITY_LINKING_V1 — atomic session swap for the firm
 * switcher. Authorises the swap one of two ways — the target shares the
 * session's identity, or it carries the address the session was minted
 * against (portal_contact_sessions.verified_email, migration 0182) — then
 * revokes the current session and mints a new one. Returns the new session
 * token (the route handler is responsible for setting the cookie).
 *
 * It must never compare the contact's CURRENT email column: staff can edit
 * that, which briefly made this a cross-tenant pivot.
 *
 * **Authorization is the highest-risk surface in this feature.** A
 * missed check here is horizontal escalation between firms. Two
 * defenses:
 *   1. current session must have a non-null identity_id;
 *   2. target contact's identity_id must equal that identity_id AND
 *      its status must be 'active'.
 * Both are enforced inside the transaction to close TOCTOU windows.
 */
export async function switchToContact(args: {
  currentSessionToken: string;
  targetContactId: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<VerifiedSession> {
  if (!isLinkingEnabled()) {
    throw AppError.notFound('Endpoint not available');
  }
  const currentHash = sha256Hex(args.currentSessionToken);
  const session = await db.query.portalContactSessions.findFirst({
    where: eq(portalContactSessions.tokenHash, currentHash),
  });
  if (!session) throw AppError.unauthorized('Portal session not found', 'NO_SESSION');
  if (session.expiresAt.getTime() < Date.now()) {
    throw AppError.unauthorized('Portal session expired', 'SESSION_EXPIRED');
  }
  const current = await db.query.portalContacts.findFirst({
    where: eq(portalContacts.id, session.contactId),
  });
  if (!current) throw AppError.unauthorized('Portal session not found', 'NO_SESSION');

  const target = await db.query.portalContacts.findFirst({
    where: eq(portalContacts.id, args.targetContactId),
  });
  if (!target || target.status !== 'active') {
    // Same generic error for both not-found and inactive to avoid
    // probing.
    throw AppError.forbidden('Target contact not available', 'TARGET_UNAVAILABLE');
  }

  // The authz check, one of two ways. Either both contacts hang off the same
  // identity (the client set a password), or both carry the address this
  // SESSION was minted against — the one whose control its holder actually
  // proved by consuming the link sent to it.
  //
  // It compares session.verifiedEmail, never the contact's current email
  // column: that column is editable by any non-readonly staff user of the
  // tenant, so comparing it let a staff member point a contact they had
  // signed in as at a victim's address in an unrelated tenant and switch
  // into that tenant's portal. Sessions minted before migration 0182 have
  // no recorded address and are refused this path; they expire within the
  // 24-hour session TTL.
  const sameIdentity = !!session.identityId && target.identityId === session.identityId;
  const pinned = session.verifiedEmail ? normalizeEmail(session.verifiedEmail) : null;
  const sameEmail =
    !!pinned
    && normalizeEmail(target.email) === pinned
    && normalizeEmail(current.email) === pinned
    && current.status === 'active';
  if (!sameIdentity && !sameEmail) {
    throw AppError.forbidden('Target contact not available', 'TARGET_UNAVAILABLE');
  }

  const newToken = generateToken();
  const newHash = sha256Hex(newToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 60 * 60 * 1000);

  return db.transaction(async (tx) => {
    // Revoke the current session by deleting it. Deletion (vs.
    // updating expiry) makes the swap visible to the cron purge job
    // and ensures any in-flight request holding the old cookie hash
    // fails on the next resolveSession call.
    await tx
      .delete(portalContactSessions)
      .where(eq(portalContactSessions.id, session.id));

    await tx.insert(portalContactSessions).values({
      tenantId: target.tenantId,
      contactId: target.id,
      // Carried only when the switch was authorised by identity; an
      // email-verified switch has no identity to carry and stays null,
      // which the next switch re-derives from the address.
      identityId: sameIdentity ? session.identityId : null,
      tokenHash: newHash,
      // Carried across the switch: the holder proved this address, and the
      // target contact had to match it (or share an identity).
      verifiedEmail: session.verifiedEmail ?? normalizeEmail(current.email),
      expiresAt,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
    });
    await tx
      .update(portalContacts)
      .set({ lastSeenAt: new Date() })
      .where(eq(portalContacts.id, target.id));

    // Audited on BOTH sides: the client being left keeps a record that a
    // session departed, which is the half a single row was missing.
    const before = { fromContactId: session.contactId, fromTenantId: session.tenantId };
    const after = {
      toContactId: target.id,
      toTenantId: target.tenantId,
      basis: sameIdentity ? 'identity' : 'verified_email',
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
    };
    await auditLog(target.tenantId, 'update', 'portal_contact_session', session.id, before, after);
    if (session.tenantId !== target.tenantId) {
      await auditLog(session.tenantId, 'update', 'portal_contact_session', session.id, before, after);
    }

    const cos = await tx
      .select({
        companyId: portalContactCompanies.companyId,
        companyName: companies.businessName,
        role: portalContactCompanies.role,
      })
      .from(portalContactCompanies)
      .innerJoin(companies, eq(portalContactCompanies.companyId, companies.id))
      .where(eq(portalContactCompanies.contactId, target.id));

    return {
      sessionToken: newToken,
      contactId: target.id,
      tenantId: target.tenantId,
      expiresAt,
      companies: cos,
    };
  });
}

export async function logout(sessionToken: string): Promise<void> {
  if (!sessionToken) return;
  const hash = sha256Hex(sessionToken);
  await db
    .delete(portalContactSessions)
    .where(eq(portalContactSessions.tokenHash, hash));
}

// Periodic cleaner — called from the existing scheduler tick or an
// ad-hoc admin endpoint. Removes expired magic links + sessions so
// the tables don't grow unbounded.
export async function purgeExpired(): Promise<{ links: number; sessions: number }> {
  const now = new Date();
  const linksRes = await db
    .delete(portalMagicLinks)
    .where(lt(portalMagicLinks.expiresAt, now));
  const sessionsRes = await db
    .delete(portalContactSessions)
    .where(lt(portalContactSessions.expiresAt, now));
  return {
    links: (linksRes as { rowCount?: number }).rowCount ?? 0,
    sessions: (sessionsRes as { rowCount?: number }).rowCount ?? 0,
  };
}

// 8.4 — preview ("View as Client") tokens. Signed JWT carrying the
// initiating staff user, the impersonated contact + company, the
// preview origin, and an explicit isPreview flag. The token is
// distinct from the magic-link cookie session: it embeds bookkeeper
// authentication and rides in its own cookie so portal middleware
// can detect "this is a preview" and short-circuit every write.

const PREVIEW_TTL_SEC = 30 * 60; // 30 minutes per the build plan

export interface PreviewTokenPayload {
  initiatingUserId: string;
  tenantId: string;
  contactId: string;
  companyId: string;
  origin: 'contact_detail' | 'contact_list' | 'close_page' | 'question_view';
  previewSessionId: string;
  iat: number;
  exp: number;
}

export async function startPreview(args: {
  initiatingUserId: string;
  initiatingUserRole: string;
  tenantId: string;
  contactId: string;
  companyId: string;
  origin: 'contact_detail' | 'contact_list' | 'close_page' | 'question_view';
}): Promise<{ token: string; expiresAt: Date; previewSessionId: string }> {
  // Practice-level allowlist + enable check.
  const practice = await db.query.portalSettingsPerPractice.findFirst({
    where: eq(portalSettingsPerPractice.tenantId, args.tenantId),
  });
  if (practice && !practice.previewEnabled) {
    throw AppError.forbidden('Preview mode is disabled for this practice');
  }
  const allowedRoles = practice?.previewAllowedRoles
    ? practice.previewAllowedRoles.split(',').map((s) => s.trim()).filter(Boolean)
    : ['owner', 'bookkeeper', 'accountant'];
  if (!allowedRoles.includes(args.initiatingUserRole)) {
    throw AppError.forbidden('Your role is not allowed to start preview sessions');
  }

  // Verify contact + company belong to tenant and are linked.
  const contact = await db.query.portalContacts.findFirst({
    where: and(eq(portalContacts.tenantId, args.tenantId), eq(portalContacts.id, args.contactId)),
  });
  if (!contact) throw AppError.notFound('Contact not found');
  const co = await db.query.companies.findFirst({
    where: and(eq(companies.tenantId, args.tenantId), eq(companies.id, args.companyId)),
  });
  if (!co) throw AppError.notFound('Company not found');
  const link = await db
    .select({ id: portalContactCompanies.contactId })
    .from(portalContactCompanies)
    .where(
      and(
        eq(portalContactCompanies.contactId, args.contactId),
        eq(portalContactCompanies.companyId, args.companyId),
      ),
    )
    .limit(1);
  if (link.length === 0) {
    throw AppError.badRequest('Contact is not linked to this company');
  }

  // Insert the preview_sessions audit row first — the JWT carries its id.
  const inserted = await db
    .insert(previewSessions)
    .values({
      tenantId: args.tenantId,
      userId: args.initiatingUserId,
      contactId: args.contactId,
      companyId: args.companyId,
      origin: args.origin,
    })
    .returning({ id: previewSessions.id });
  const session = inserted[0];
  if (!session) throw AppError.badRequest('Insert failed');

  const expiresAt = new Date(Date.now() + PREVIEW_TTL_SEC * 1000);
  const token = jwt.sign(
    {
      initiatingUserId: args.initiatingUserId,
      tenantId: args.tenantId,
      contactId: args.contactId,
      companyId: args.companyId,
      origin: args.origin,
      previewSessionId: session.id,
    },
    env.JWT_SECRET,
    { expiresIn: PREVIEW_TTL_SEC },
  );

  // Audit event so the practice-level "Preview sessions last 30 days"
  // report has a record alongside the standard audit feed.
  await auditLog(
    args.tenantId,
    'create',
    'preview_session_start',
    session.id,
    null,
    {
      contactId: args.contactId,
      companyId: args.companyId,
      origin: args.origin,
    },
    args.initiatingUserId,
  );

  return { token, expiresAt, previewSessionId: session.id };
}

export function verifyPreviewToken(token: string): PreviewTokenPayload {
  try {
    // Pin HS256 to match every other jwt.verify site in the codebase
    // (auth.ts, staff-ip-allowlist.ts, tfa.service.ts, attachments.routes.ts).
    // A preview token grants staff impersonation of a client portal, so this
    // is the wrong place to be the lone unpinned verify — fail closed against
    // any future algorithm-confusion footgun.
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as PreviewTokenPayload;
    // Claim-shape check: any other JWT_SECRET-signed token (e.g. a session
    // access token) must not be accepted here just because the signature
    // verifies. Previously this only failed downstream by accident (the
    // undefined contactId lookup found no contact).
    if (!payload.previewSessionId || !payload.contactId || !payload.tenantId || !payload.initiatingUserId) {
      throw AppError.unauthorized('Preview token invalid or expired', 'PREVIEW_TOKEN_INVALID');
    }
    return payload;
  } catch {
    throw AppError.unauthorized('Preview token invalid or expired', 'PREVIEW_TOKEN_INVALID');
  }
}

export async function endPreview(previewSessionId: string, initiatingUserId: string): Promise<void> {
  const session = await db.query.previewSessions.findFirst({
    where: eq(previewSessions.id, previewSessionId),
  });
  if (!session || session.endedAt) return;
  const now = new Date();
  const durationSeconds = Math.floor((now.getTime() - session.startedAt.getTime()) / 1000);
  await db
    .update(previewSessions)
    .set({ endedAt: now, durationSeconds })
    .where(eq(previewSessions.id, previewSessionId));
  await auditLog(
    session.tenantId,
    'update',
    'preview_session_end',
    previewSessionId,
    { startedAt: session.startedAt },
    { endedAt: now, durationSeconds },
    initiatingUserId,
  );
}

// Looks up tenant id by host header (custom-domain mapping per
// portal_settings_per_practice.custom_domain). Used when the portal
// is reached via a CF-Tunnel-fronted vanity domain rather than the
// firm's app URL.
export async function resolveTenantByHost(host: string): Promise<string | null> {
  const cleaned = host.replace(/^www\./, '').toLowerCase();
  const row = await db.query.portalSettingsPerPractice.findFirst({
    where: eq(portalSettingsPerPractice.customDomain, cleaned),
  });
  return row?.tenantId ?? null;
}

// Tenants where this email is an ACTIVE portal contact. Used by the
// login page's no-firm-context path (bare /portal/login, no ?firm=,
// no custom domain): a contact just enters their email and we send a
// sign-in link for each firm they belong to. Returns [] for unknown
// emails — the caller still answers ok:true, so this stays
// enumeration-safe (no observable difference for a non-existent email).
export async function resolveActiveContactTenants(email: string): Promise<string[]> {
  const normalized = normalizeEmail(email);
  if (!normalized.includes('@')) return [];
  const rows = await db
    .select({ tenantId: portalContacts.tenantId })
    .from(portalContacts)
    .where(and(eq(portalContacts.email, normalized), eq(portalContacts.status, 'active')));
  // De-dupe defensively (one active contact per tenant is expected).
  return Array.from(new Set(rows.map((r) => r.tenantId)));
}
