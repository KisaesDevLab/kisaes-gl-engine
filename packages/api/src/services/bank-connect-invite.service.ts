// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Bank connection invites: staff email/SMS a client a tokenized public link
// (/connect/:token) that runs Plaid Link with no MyBooks login. Clones the
// W-9 request pattern (portal-1099.service.ts): 32-byte token, SHA-256-only
// storage, expiry auto-flip, console-stub mail/SMS for dev. The resulting
// Plaid connection is attributed to the INVITING staff user via
// plaidConnection.createConnection(invite.createdBy, …), which preserves the
// orphan guard (abandoned exchanges revoke the Item at Plaid) and makes the
// item visible to the inviter for mapping. One invite stays connectable for
// multiple institutions until it expires or is revoked.

import crypto from 'crypto';
import { createMailTransport } from '../utils/mail-transport.js';
import { eq, and, or, desc, count, gt, gte, lt, inArray, ilike, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { bankConnectInvites, users, tenants, companies, portalSettingsPerPractice, plaidItems } from '../db/schema/index.js';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import { getSmtpSettings } from './admin.service.js';
import { env } from '../config/env.js';
import { appBasePath } from '../utils/base-url.js';
import { escapeHtml, safeSubjectSegment } from '../utils/html-escape.js';
import { recordStaffEmail } from './staff-email-audit.service.js';

export const INVITE_TTL_DAYS = 7;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

interface MailerHandle {
  send: (to: string, subject: string, html: string, text: string) => Promise<void>;
  isStub: boolean;
}

// Same console-stub shape as the W-9 mailer so dev environments exercise
// the full flow without SMTP credentials.
async function getMailer(): Promise<MailerHandle> {
  const smtp = await getSmtpSettings();
  const from = smtp.smtpFrom || 'noreply@example.com';
  if (!smtp.smtpHost) {
    return {
      isStub: true,
      send: async (to, subject, _html, text) => {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({
          ts: new Date().toISOString(), level: 'info',
          component: 'bank-connect-mail-stub', event: 'send',
          to, subject, preview: text.slice(0, 400),
        }));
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
    isStub: false,
    send: async (to, subject, html, text) => {
      await transport.sendMail({ from, to, subject, html, text });
    },
  };
}

/** True when a text-message provider is set up on this server. */
async function smsServiceConfigured(): Promise<boolean> {
  try {
    const { getRawConfig } = await import('./tfa-config.service.js');
    return !!(await getRawConfig()).smsProvider;
  } catch {
    return false;
  }
}

/** The channels of an invite that this server has no service for. */
type DeliveryChannel = 'email' | 'sms';

/**
 * Which of the invite's channels cannot be delivered because no mail
 * server / text provider is set up, and whether that is every channel the
 * invite has (`nothing`: no message would reach the client).
 */
async function deliveryGap(email: string | null, phone: string | null): Promise<{ notConfigured: DeliveryChannel[]; nothing: boolean }> {
  const notConfigured: DeliveryChannel[] = [];
  if (email && (await getMailer()).isStub) notConfigured.push('email');
  if (phone && !(await smsServiceConfigured())) notConfigured.push('sms');
  const wanted = (email ? 1 : 0) + (phone ? 1 : 0);
  return { notConfigured, nothing: wanted > 0 && notConfigured.length === wanted };
}

/**
 * What to do when no message can be delivered. Called BEFORE the invite row
 * is written or its token rotated.
 *
 * Default: 400 DELIVERY_NOT_CONFIGURED, so no invite is recorded and nothing
 * is reported as sent. That is what every caller without a person in front
 * of it gets (the sync worker's automatic repair invite).
 *
 * `linkIfNotDelivered` (owner decision 2026-12-22, bank-invite-link-v1): the
 * staff routes pass it. The invite is created, nothing is sent, and the
 * caller gets the link back ONCE to pass on by hand. Returns true in that
 * case. The link is a bearer link, so it goes only to the person who just
 * made it (a caller the invite routes already allow to invite), only when
 * nothing could be delivered, and it is never stored, listed or audited
 * (the audit row says `linkShown: true`).
 */
async function linkInsteadOfDelivery(
  email: string | null, phone: string | null, linkIfNotDelivered: boolean | undefined,
): Promise<{ handOver: boolean; notConfigured: DeliveryChannel[] }> {
  const gap = await deliveryGap(email, phone);
  if (!gap.nothing) return { handOver: false, notConfigured: gap.notConfigured };
  if (linkIfNotDelivered) return { handOver: true, notConfigured: gap.notConfigured };
  const what = email && phone
    ? 'Email and text messaging are not set up on this server'
    : email ? 'Email is not set up on this server' : 'Text messaging is not set up on this server';
  throw AppError.badRequest(
    `${what}, so the invite was not sent. Set it up under Admin settings, then send the invite again.`,
    'DELIVERY_NOT_CONFIGURED',
    { notConfigured: gap.notConfigured },
  );
}

/** The public link of an invite. The token exists only here and in the message sent. */
function inviteLink(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, '')}/connect/${encodeURIComponent(token)}`;
}

/** `sent_via`: the channels the invite was addressed to, or 'link' when
 *  nothing could be sent and staff were handed the link instead. */
function sentViaOf(email: string | null, phone: string | null, handOver: boolean): string {
  if (handOver) return 'link';
  return email && phone ? 'both' : email ? 'email' : 'sms';
}

/** What a staff caller is told about delivery (additive; `link` only when nothing was sent). */
export interface InviteDelivery {
  channels: Array<'email' | 'sms'>;
  notConfigured?: DeliveryChannel[];
  /** False when no message left this server. */
  delivered: boolean;
  /** Only with `linkIfNotDelivered`, and only when nothing was delivered. Shown once; not stored. */
  link?: string;
}

function deliveryOf(channels: Array<'email' | 'sms'>, notConfigured: DeliveryChannel[], link?: string): InviteDelivery {
  return {
    channels,
    ...(notConfigured.length > 0 ? { notConfigured } : {}),
    delivered: channels.length > 0,
    ...(link ? { link } : {}),
  };
}

async function sendInviteSms(phone: string, body: string): Promise<{ success: boolean; error?: string; isStub?: boolean }> {
  try {
    const { getRawConfig } = await import('./tfa-config.service.js');
    const cfg = await getRawConfig();
    if (!cfg.smsProvider) {
      // No provider: nothing is sent, and nothing is reported as sent.
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({
        ts: new Date().toISOString(), level: 'info',
        component: 'bank-connect-sms-stub', event: 'not_sent',
        to: phone, preview: body.slice(0, 200),
      }));
      return { success: false, isStub: true, error: 'Text messaging is not set up on this server' };
    }
    const { getSmsProvider } = await import('./sms-providers/index.js');
    const provider = getSmsProvider(cfg);
    const result = await provider.sendText(phone, body);
    return { success: result.success, error: result.error };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'SMS dispatch failed' };
  }
}

/**
 * SMS body targets a single GSM-7 segment (160 chars) like the W-9 sender.
 * The link alone is ~100 chars (origin + /connect/ + 64-hex token), so the
 * fixed overhead must stay under ~60 — no firm name, no expiry note. The
 * firm's identity and the personal message ride the email channel; the SMS
 * is the link carrier.
 */
export function buildInviteSmsBody(link: string): string {
  return `Your accountant asked you to securely connect your bank: ${link}`;
}

/** Repair variant, same single-segment budget — no bank name, no expiry. */
export function buildRepairSmsBody(link: string): string {
  return `Your bank connection needs attention. Fix it securely here: ${link}`;
}

/** Firm display name shown on the public page: company > tenant. */
async function firmNameFor(tenantId: string, companyId?: string | null): Promise<string> {
  if (companyId) {
    const co = await db.query.companies.findFirst({
      where: and(eq(companies.tenantId, tenantId), eq(companies.id, companyId)),
    });
    if (co?.businessName) return co.businessName;
  }
  const t = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
  return t?.name ?? 'Your accountant';
}

/**
 * The dashboard-registered OAuth return URL. Built from PUBLIC_URL (never
 * from request headers — Plaid requires one stable registered URI, and the
 * appliance is reachable from several origins). Undefined when PUBLIC_URL
 * is unset: link tokens then omit redirect_uri and OAuth institutions
 * (Chase, Capital One) won't complete — non-OAuth banks still work.
 */
export function oauthRedirectUri(): string | undefined {
  if (!env.PUBLIC_URL) return undefined;
  const origin = env.PUBLIC_URL.replace(/\/+$/, '');
  const basePath = appBasePath().replace(/\/+$/, '');
  return `${origin}${basePath}/connect/oauth-return`;
}

async function composeAndSend(args: {
  invite: { id: string; recipientName: string; recipientEmail: string | null; recipientPhone: string | null; message: string | null };
  tenantId: string;
  companyId?: string | null;
  token: string;
  baseUrl: string;
  // Present on repair invites: switches copy from "connect your bank" to
  // "your existing connection needs its login updated".
  repair?: { institutionName: string | null };
}): Promise<{ channels: Array<'email' | 'sms'>; notConfigured: DeliveryChannel[]; viaEmailStub: boolean; smsError?: string }> {
  const firmName = await firmNameFor(args.tenantId, args.companyId);
  const link = inviteLink(args.baseUrl, args.token);
  // `channels` lists only what was really handed to a mail server or a text
  // provider. A channel with no service behind it goes to `notConfigured`.
  const channels: Array<'email' | 'sms'> = [];
  const notConfigured: DeliveryChannel[] = [];
  let viaEmailStub = false;
  let smsError: string | undefined;

  if (args.invite.recipientEmail) {
    const greeting = `Hello ${args.invite.recipientName},`;
    // HTML variants of every user/tenant-supplied fragment. The plain-text
    // body keeps the raw values.
    const hGreeting = escapeHtml(greeting);
    const hFirm = escapeHtml(firmName);
    const hMessage = args.invite.message ? escapeHtml(args.invite.message) : '';
    let subject: string, text: string, html: string;
    if (args.repair) {
      const bank = args.repair.institutionName || 'your bank';
      const hBank = escapeHtml(bank);
      subject = safeSubjectSegment(`${firmName} — action needed: update your ${bank} connection`);
      text = `${greeting}\n\n${bank} has stopped sharing transactions with ${firmName} — this usually happens after a password change or a security update at the bank. Open the link below to update your login; it takes about a minute and your credentials go directly to your bank, never to us.\n\n${link}\n\nThe link is valid for ${INVITE_TTL_DAYS} days.${args.invite.message ? `\n\n${args.invite.message}` : ''}`;
      html = `<p>${hGreeting}</p><p><strong>${hBank}</strong> has stopped sharing transactions with <strong>${hFirm}</strong> — this usually happens after a password change or a security update at the bank. Updating your login takes about a minute, and your credentials go directly to your bank — never to us.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 16px;text-decoration:none;border-radius:6px">Fix bank connection</a></p><p style="color:#888;font-size:12px">Link valid for ${INVITE_TTL_DAYS} days. If you didn't expect this, you can ignore this message.</p>${hMessage ? `<hr><p>${hMessage}</p>` : ''}`;
    } else {
      subject = safeSubjectSegment(`${firmName} — connect your bank account`);
      text = `${greeting}\n\n${firmName} has asked you to securely connect your bank account so your bookkeeping stays up to date. Open the link below to get started — it takes about two minutes and your banking credentials go directly to your bank, never to us.\n\n${link}\n\nThe link is valid for ${INVITE_TTL_DAYS} days.${args.invite.message ? `\n\n${args.invite.message}` : ''}`;
      html = `<p>${hGreeting}</p><p><strong>${hFirm}</strong> has asked you to securely connect your bank account so your bookkeeping stays up to date. It takes about two minutes, and your banking credentials go directly to your bank — never to us.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 16px;text-decoration:none;border-radius:6px">Connect your bank</a></p><p style="color:#888;font-size:12px">Link valid for ${INVITE_TTL_DAYS} days. If you didn't expect this, you can ignore this message.</p>${hMessage ? `<hr><p>${hMessage}</p>` : ''}`;
    }
    const mailer = await getMailer();
    // The stub still logs the message (a developer can read the link in the
    // server log), but a stub is not a delivery.
    await mailer.send(args.invite.recipientEmail, subject, html, text);
    viaEmailStub = mailer.isStub;
    if (mailer.isStub) notConfigured.push('email');
    else channels.push('email');
  }

  if (args.invite.recipientPhone) {
    const result = await sendInviteSms(args.invite.recipientPhone, args.repair ? buildRepairSmsBody(link) : buildInviteSmsBody(link));
    if (result.success) channels.push('sms');
    else if (result.isStub) notConfigured.push('sms');
    else {
      smsError = result.error ?? 'SMS delivery failed';
      // A failed text with no delivered email = nothing delivered — fail loud.
      if (channels.length === 0) {
        throw AppError.badRequest(`SMS delivery failed: ${smsError}`);
      }
    }
  }

  return { channels, notConfigured, viaEmailStub, smsError };
}

/** SMS channel gate: per-tenant outbound switch + STOP-list check. */
async function assertSmsAllowed(tenantId: string, phone: string): Promise<void> {
  const settings = await db.query.portalSettingsPerPractice.findFirst({
    where: eq(portalSettingsPerPractice.tenantId, tenantId),
  });
  if (!settings?.smsOutboundEnabled) {
    throw AppError.badRequest(
      'Outbound SMS is disabled for this practice — enable it under Client Portal → Settings → Text messaging, or send the invite by email.',
    );
  }
  const { isPhoneSuppressed } = await import('./sms-suppression.service.js');
  if (await isPhoneSuppressed(phone)) {
    throw AppError.badRequest('This phone number has opted out of text messages (STOP). Send the invite by email instead.');
  }
}

export async function createInvite(args: {
  tenantId: string;
  companyId?: string | null;
  createdBy: string;
  recipientName: string;
  email?: string;
  phone?: string;
  message?: string;
  baseUrl: string;
  /** Staff routes only: with nothing to send with, create the invite and return its link once. */
  linkIfNotDelivered?: boolean;
}): Promise<{ inviteId: string } & InviteDelivery> {
  const email = args.email?.trim().toLowerCase() || null;
  const phone = args.phone?.trim() || null;
  const recipientName = args.recipientName.trim();
  if (!recipientName) throw AppError.badRequest('Recipient name is required');
  if (!email && !phone) throw AppError.badRequest('Provide an email address, a phone number, or both');
  if (phone) await assertSmsAllowed(args.tenantId, phone);
  // Nothing to send with: refuse before an invite is recorded as sent, or
  // (staff routes) create it and hand the link to the person inviting.
  const { handOver, notConfigured: gap } = await linkInsteadOfDelivery(email, phone, args.linkIfNotDelivered);

  const inviter = await db.query.users.findFirst({ where: eq(users.id, args.createdBy) });

  const token = generateToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
  const [row] = await db.insert(bankConnectInvites).values({
    tenantId: args.tenantId,
    companyId: args.companyId ?? null,
    recipientName,
    recipientEmail: email,
    recipientPhone: phone,
    message: args.message?.trim() || null,
    tokenHash: sha256Hex(token),
    status: 'sent',
    sentVia: sentViaOf(email, phone, handOver),
    expiresAt,
    createdBy: args.createdBy,
    createdByName: inviter?.displayName ?? null,
    createdByEmail: inviter?.email ?? null,
  }).returning();
  if (!row) throw AppError.internal('Invite insert failed');

  if (handOver) {
    // Nothing is composed or sent (so the link is in no log either). The
    // audit row records that the link was shown, never the link.
    await auditLog(args.tenantId, 'create', 'bank_connect_invite', row.id, null, {
      recipientName, email, phone, channels: [], notConfigured: gap, delivered: false, linkShown: true,
    }, args.createdBy);
    return { inviteId: row.id, ...deliveryOf([], gap, inviteLink(args.baseUrl, token)) };
  }

  const sent = await composeAndSend({
    invite: { id: row.id, recipientName, recipientEmail: email, recipientPhone: phone, message: row.message },
    tenantId: args.tenantId,
    companyId: args.companyId,
    token,
    baseUrl: args.baseUrl,
  });

  await auditLog(args.tenantId, 'create', 'bank_connect_invite', row.id, null, {
    recipientName, email, phone, channels: sent.channels,
    viaEmailStub: sent.viaEmailStub, smsError: sent.smsError,
    ...(sent.notConfigured.length > 0 ? { notConfigured: sent.notConfigured } : {}),
  }, args.createdBy);

  return { inviteId: row.id, ...deliveryOf(sent.channels, sent.notConfigured) };
}

/** The most recent invite that touched this plaid item — the connection's
 * client of record. Used to infer the repair recipient. */
async function latestInviteForItem(plaidItemId: string) {
  return db.query.bankConnectInvites.findFirst({
    where: or(
      eq(bankConnectInvites.connectedPlaidItemId, plaidItemId),
      eq(bankConnectInvites.repairPlaidItemId, plaidItemId),
    ),
    orderBy: desc(bankConnectInvites.sentAt),
  });
}

/**
 * Send a "fix your bank login" link for an existing plaid item. The link
 * opens Plaid Link in UPDATE MODE against the item — no new Item, no
 * token exchange, mappings and history untouched.
 *
 * Recipient defaults to the client of record (the most recent invite that
 * connected or repaired this item); staff may override via args.recipient.
 * Items connected by staff in-app have no invite trail — those throw, and
 * staff repairs them with the in-app Fix Now button instead.
 */
export async function createRepairInvite(args: {
  plaidItemId: string;
  requestedBy?: string; // absent on worker auto-sends
  recipient?: { name: string; email?: string; phone?: string };
  message?: string;
  baseUrl: string;
  autoSent?: boolean;
  /** Staff route only (never the worker): with nothing to send with, create the invite and return its link once. */
  linkIfNotDelivered?: boolean;
}): Promise<{ inviteId: string; recipientName: string } & InviteDelivery> {
  const item = await db.query.plaidItems.findFirst({ where: eq(plaidItems.id, args.plaidItemId) });
  if (!item || item.itemStatus === 'removed') throw AppError.notFound('Bank connection not found');

  const prior = await latestInviteForItem(args.plaidItemId);
  if (!prior && !args.recipient?.email && !args.recipient?.phone) {
    throw AppError.badRequest(
      'No client on record for this connection — it was connected in-app. Use Fix Now, or provide a recipient email/phone.',
    );
  }

  const tenantId = prior?.tenantId;
  if (!tenantId) throw AppError.badRequest('No inviting practice on record for this connection');
  const recipientName = (args.recipient?.name || prior?.recipientName || '').trim();
  let email = (args.recipient ? args.recipient.email : prior?.recipientEmail)?.trim().toLowerCase() || null;
  let phone = (args.recipient ? args.recipient.phone : prior?.recipientPhone)?.trim() || null;
  if (!recipientName) throw AppError.badRequest('Recipient name is required');
  if (!email && !phone) throw AppError.badRequest('Provide an email address, a phone number, or both');
  if (phone) {
    if (args.autoSent) {
      // Worker context: a closed SMS gate (practice switch off, STOP list)
      // downgrades to email-only instead of failing the whole send.
      try { await assertSmsAllowed(tenantId, phone); } catch { phone = email ? null : phone; }
      if (!email && !phone) throw AppError.badRequest('SMS is the only channel on record and it is unavailable');
    } else {
      await assertSmsAllowed(tenantId, phone);
    }
  }

  const createdBy = args.requestedBy ?? prior?.createdBy;
  if (!createdBy) throw AppError.badRequest('No inviting user on record for this connection');
  // Nothing to send with: refuse before an invite is recorded as sent, or
  // (the staff route) create it and hand the link to the person asking. An
  // automatic send has nobody to hand it to and is always refused.
  const { handOver, notConfigured: gap } = await linkInsteadOfDelivery(
    email, phone, !!args.linkIfNotDelivered && !args.autoSent && !!args.requestedBy,
  );
  const inviter = await db.query.users.findFirst({ where: eq(users.id, createdBy) });

  const token = generateToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
  const [row] = await db.insert(bankConnectInvites).values({
    tenantId,
    companyId: prior?.companyId ?? null,
    recipientName,
    recipientEmail: email,
    recipientPhone: phone,
    message: args.message?.trim() || null,
    kind: 'repair',
    repairPlaidItemId: args.plaidItemId,
    autoSent: args.autoSent ?? false,
    tokenHash: sha256Hex(token),
    status: 'sent',
    sentVia: sentViaOf(email, phone, handOver),
    expiresAt,
    createdBy,
    createdByName: inviter?.displayName ?? prior?.createdByName ?? null,
    createdByEmail: inviter?.email ?? prior?.createdByEmail ?? null,
  }).returning();
  if (!row) throw AppError.internal('Invite insert failed');

  if (handOver) {
    await auditLog(tenantId, 'create', 'bank_connect_invite', row.id, null, {
      kind: 'repair', plaidItemId: args.plaidItemId, institutionName: item.institutionName,
      recipientName, email, phone, channels: [], autoSent: false,
      notConfigured: gap, delivered: false, linkShown: true,
    }, createdBy);
    return { inviteId: row.id, recipientName, ...deliveryOf([], gap, inviteLink(args.baseUrl, token)) };
  }

  const sent = await composeAndSend({
    invite: { id: row.id, recipientName, recipientEmail: email, recipientPhone: phone, message: row.message },
    tenantId,
    companyId: row.companyId,
    token,
    baseUrl: args.baseUrl,
    repair: { institutionName: item.institutionName },
  });

  await auditLog(tenantId, 'create', 'bank_connect_invite', row.id, null, {
    kind: 'repair', plaidItemId: args.plaidItemId, institutionName: item.institutionName,
    recipientName, email, phone, channels: sent.channels, autoSent: args.autoSent ?? false,
    viaEmailStub: sent.viaEmailStub, smsError: sent.smsError,
    ...(sent.notConfigured.length > 0 ? { notConfigured: sent.notConfigured } : {}),
  }, createdBy);

  return { inviteId: row.id, recipientName, ...deliveryOf(sent.channels, sent.notConfigured) };
}

// Auto-send throttle: at most one worker-dispatched repair invite per item
// per 72h, and at most 3 per 30 days. Manual sends are never throttled and
// don't count against the caps.
const AUTO_REPAIR_MIN_GAP_MS = 72 * 60 * 60 * 1000;
const AUTO_REPAIR_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const AUTO_REPAIR_MAX_PER_WINDOW = 3;

/**
 * Worker entry point: on a credential failure, email/SMS the client of
 * record a repair link — best-effort and throttled. Every skip reason
 * returns quietly (this runs inside the sync error path; it must never
 * mask the original sync failure).
 */
export async function autoSendRepairInvite(plaidItemId: string): Promise<{ sent: boolean; reason?: string }> {
  if (!env.PUBLIC_URL) return { sent: false, reason: 'PUBLIC_URL not configured' };

  const { getConfig } = await import('./plaid-client.service.js');
  if (!(await getConfig()).autoRepairInvites) return { sent: false, reason: 'auto-repair invites disabled' };

  const prior = await latestInviteForItem(plaidItemId);
  if (!prior) return { sent: false, reason: 'no client on record (staff-connected item)' };

  const { isEnabled } = await import('./feature-flags.service.js');
  if (!(await isEnabled(prior.tenantId, 'BANK_CONNECT_INVITES_V1'))) {
    return { sent: false, reason: 'invites feature disabled for tenant' };
  }

  // Gap check counts EVERY repair invite for the item (a staff manual send
  // an hour ago should also silence the worker); the 30-day cap counts only
  // auto-sends so manual activity never exhausts the worker's budget.
  const recent = await db.select().from(bankConnectInvites).where(and(
    eq(bankConnectInvites.repairPlaidItemId, plaidItemId),
    eq(bankConnectInvites.kind, 'repair'),
    gt(bankConnectInvites.sentAt, new Date(Date.now() - AUTO_REPAIR_WINDOW_MS)),
  )).orderBy(desc(bankConnectInvites.sentAt));
  if (recent.filter((r) => r.autoSent).length >= AUTO_REPAIR_MAX_PER_WINDOW) return { sent: false, reason: 'auto-send cap reached' };
  if (recent[0] && recent[0].sentAt.getTime() > Date.now() - AUTO_REPAIR_MIN_GAP_MS) {
    return { sent: false, reason: 'sent recently' };
  }

  const origin = env.PUBLIC_URL.replace(/\/+$/, '');
  const basePath = appBasePath().replace(/\/+$/, '');
  let result: Awaited<ReturnType<typeof createRepairInvite>>;
  try {
    result = await createRepairInvite({ plaidItemId, baseUrl: `${origin}${basePath}`, autoSent: true });
  } catch (err) {
    // No mail server / text provider: skip quietly, record nothing as sent.
    if (err instanceof AppError && err.code === 'DELIVERY_NOT_CONFIGURED') {
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({
        ts: new Date().toISOString(), level: 'info', component: 'bank-connect-invite',
        event: 'auto_repair_invite_skipped', plaidItemId, reason: 'delivery_not_configured',
      }));
      return { sent: false, reason: 'no email or text service configured' };
    }
    throw err;
  }
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    ts: new Date().toISOString(), level: 'info', component: 'bank-connect-invite',
    event: 'auto_repair_invite_sent', plaidItemId, inviteId: result.inviteId, channels: result.channels,
  }));
  return { sent: true };
}

export type InviteStatusFilter = 'open' | 'connected' | 'expired' | 'revoked';
export type InviteKindFilter = 'connect' | 'repair';

export interface ListInvitesOpts {
  limit: number;
  offset: number;
  /** 'open' = sent/viewed and not yet expired. Expiry is lazy (the row may
   *  still say sent/viewed past its expiresAt), so open/expired are defined
   *  on expiresAt, not on the stored status alone. */
  status?: InviteStatusFilter;
  kind?: InviteKindFilter;
  /** Case-insensitive match on recipient name, email, or phone. */
  search?: string;
}

function inviteFilter(tenantId: string, opts: ListInvitesOpts): SQL {
  const now = new Date();
  const conds: SQL[] = [eq(bankConnectInvites.tenantId, tenantId)];
  const pending = inArray(bankConnectInvites.status, ['sent', 'viewed']);
  if (opts.status === 'open') {
    conds.push(and(pending, gte(bankConnectInvites.expiresAt, now))!);
  } else if (opts.status === 'expired') {
    conds.push(or(eq(bankConnectInvites.status, 'expired'), and(pending, lt(bankConnectInvites.expiresAt, now)))!);
  } else if (opts.status === 'connected' || opts.status === 'revoked') {
    conds.push(eq(bankConnectInvites.status, opts.status));
  }
  if (opts.kind) conds.push(eq(bankConnectInvites.kind, opts.kind));
  const term = opts.search?.trim();
  if (term) {
    const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conds.push(or(
      ilike(bankConnectInvites.recipientName, like),
      ilike(bankConnectInvites.recipientEmail, like),
      ilike(bankConnectInvites.recipientPhone, like),
    )!);
  }
  return and(...conds)!;
}

export async function listInvites(tenantId: string, opts: ListInvitesOpts) {
  const where = inviteFilter(tenantId, opts);
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(bankConnectInvites)
      .where(where)
      .orderBy(desc(bankConnectInvites.sentAt))
      .limit(opts.limit).offset(opts.offset),
    db.select({ total: count() }).from(bankConnectInvites).where(where),
  ]);
  // Lazily reflect expiry in the listing without waiting for a public hit.
  const now = Date.now();
  const invites = rows.map((r) => ({
    ...r,
    status: (r.status === 'sent' || r.status === 'viewed') && r.expiresAt.getTime() < now ? 'expired' : r.status,
    tokenHash: undefined,
  }));
  return { invites, total: totalRow?.total ?? 0, limit: opts.limit, offset: opts.offset };
}

/**
 * Resend mints a NEW token and resets the expiry — the plaintext is never
 * stored, so the old link necessarily dies. This doubles as rotation for a
 * possibly-leaked link. Allowed for sent/viewed/expired (revives expired);
 * revoked stays revoked, connected invites are still live so resending them
 * is also allowed (client may have lost the email mid-way through banks).
 */
export async function resendInvite(
  tenantId: string, inviteId: string, userId: string, baseUrl: string,
  /** Staff route only: with nothing to send with, rotate the link and return the new one once. */
  opts: { linkIfNotDelivered?: boolean } = {},
): Promise<InviteDelivery> {
  const invite = await db.query.bankConnectInvites.findFirst({
    where: and(eq(bankConnectInvites.tenantId, tenantId), eq(bankConnectInvites.id, inviteId)),
  });
  if (!invite) throw AppError.notFound('Invite not found');
  if (invite.status === 'revoked') throw AppError.badRequest('This invite was revoked — create a new one instead');
  if (invite.recipientPhone) await assertSmsAllowed(tenantId, invite.recipientPhone);
  // Nothing to send with: refuse before the old link is replaced, or (the
  // staff route) replace it and hand the new link to the person asking.
  const { handOver, notConfigured: gap } = await linkInsteadOfDelivery(
    invite.recipientEmail, invite.recipientPhone, opts.linkIfNotDelivered,
  );

  const token = generateToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
  await db.update(bankConnectInvites).set({
    tokenHash: sha256Hex(token),
    expiresAt,
    status: invite.status === 'expired' ? 'sent' : invite.status,
    // Keeps the list honest: 'link' while nothing can be sent, the
    // addressed channels again once a resend really goes out.
    sentVia: sentViaOf(invite.recipientEmail, invite.recipientPhone, handOver),
    updatedAt: new Date(),
  }).where(and(eq(bankConnectInvites.tenantId, tenantId), eq(bankConnectInvites.id, invite.id)));

  if (handOver) {
    await auditLog(tenantId, 'update', 'bank_connect_invite', invite.id, { status: invite.status }, {
      action: 'resend', channels: [], notConfigured: gap, delivered: false, linkShown: true,
    }, userId);
    return deliveryOf([], gap, inviteLink(baseUrl, token));
  }

  const repairItem = invite.kind === 'repair' && invite.repairPlaidItemId
    ? await db.query.plaidItems.findFirst({ where: eq(plaidItems.id, invite.repairPlaidItemId) })
    : null;
  const sent = await composeAndSend({
    invite: {
      id: invite.id, recipientName: invite.recipientName,
      recipientEmail: invite.recipientEmail, recipientPhone: invite.recipientPhone,
      message: invite.message,
    },
    tenantId, companyId: invite.companyId, token, baseUrl,
    ...(invite.kind === 'repair' ? { repair: { institutionName: repairItem?.institutionName ?? null } } : {}),
  });

  await auditLog(tenantId, 'update', 'bank_connect_invite', invite.id, { status: invite.status }, {
    action: 'resend', channels: sent.channels,
    ...(sent.notConfigured.length > 0 ? { notConfigured: sent.notConfigured } : {}),
  }, userId);
  return deliveryOf(sent.channels, sent.notConfigured);
}

export async function revokeInvite(tenantId: string, inviteId: string, userId: string): Promise<void> {
  const invite = await db.query.bankConnectInvites.findFirst({
    where: and(eq(bankConnectInvites.tenantId, tenantId), eq(bankConnectInvites.id, inviteId)),
  });
  if (!invite) throw AppError.notFound('Invite not found');
  if (invite.status === 'revoked') throw AppError.badRequest('Invite is already revoked');
  await db.update(bankConnectInvites).set({
    status: 'revoked', revokedAt: new Date(), revokedBy: userId, updatedAt: new Date(),
  }).where(eq(bankConnectInvites.id, invite.id));
  await auditLog(tenantId, 'update', 'bank_connect_invite', invite.id, { status: invite.status }, { status: 'revoked' }, userId);
}

/**
 * Resolve a live invite from its raw token. Expiry auto-flips like the W-9
 * loader; UNLIKE W-9, `connected` invites stay loadable and connectable —
 * one link commonly serves several institutions until it expires.
 */
async function loadLiveInvite(token: string) {
  const invite = await db.query.bankConnectInvites.findFirst({
    where: eq(bankConnectInvites.tokenHash, sha256Hex(token)),
  });
  if (!invite) throw AppError.notFound('Invalid or expired link');
  if (invite.status === 'revoked') throw AppError.badRequest('This link has been deactivated. Contact your accountant for a new one.', 'REVOKED');
  if (invite.expiresAt.getTime() < Date.now()) {
    if (invite.status !== 'expired') {
      await db.update(bankConnectInvites).set({ status: 'expired', updatedAt: new Date() })
        .where(eq(bankConnectInvites.id, invite.id));
    }
    throw AppError.badRequest('This link has expired. Contact your accountant for a new one.', 'EXPIRED');
  }
  return invite;
}

export async function loadInviteByToken(token: string): Promise<{
  status: string;
  kind: string;
  recipientName: string;
  firmName: string;
  institutionName: string | null;
  expiresAt: Date;
  connectionsCount: number;
}> {
  const invite = await loadLiveInvite(token);
  if (!invite.viewedAt) {
    await db.update(bankConnectInvites).set({
      viewedAt: new Date(),
      status: invite.status === 'sent' ? 'viewed' : invite.status,
      updatedAt: new Date(),
    }).where(eq(bankConnectInvites.id, invite.id));
  }
  const repairItem = invite.kind === 'repair' && invite.repairPlaidItemId
    ? await db.query.plaidItems.findFirst({ where: eq(plaidItems.id, invite.repairPlaidItemId) })
    : null;
  return {
    status: invite.status === 'sent' ? 'viewed' : invite.status,
    kind: invite.kind,
    recipientName: invite.recipientName,
    firmName: await firmNameFor(invite.tenantId, invite.companyId),
    institutionName: repairItem?.institutionName ?? null,
    expiresAt: invite.expiresAt,
    connectionsCount: invite.connectionsCount,
  };
}

export async function createLinkTokenForInvite(token: string): Promise<{ linkToken: string }> {
  const invite = await loadLiveInvite(token);
  const plaidClient = await import('./plaid-client.service.js');

  if (invite.kind === 'repair') {
    // Update mode: the link token is bound to the broken item's access
    // token — Link re-authenticates the EXISTING Item instead of creating
    // a new one, so no public-token exchange happens on success.
    if (!invite.repairPlaidItemId) throw AppError.badRequest('This repair link is missing its bank connection');
    const item = await db.query.plaidItems.findFirst({ where: eq(plaidItems.id, invite.repairPlaidItemId) });
    if (!item || item.itemStatus === 'removed') {
      throw AppError.badRequest('This bank connection no longer exists. Ask your accountant for a new connect link.');
    }
    const { decrypt } = await import('../utils/encryption.js');
    const linkToken = await plaidClient.createUpdateLinkToken('system', `bank-repair:${invite.id}`, decrypt(item.accessTokenEncrypted), {
      redirectUri: oauthRedirectUri(),
    });
    return { linkToken };
  }

  const linkToken = await plaidClient.createLinkToken('system', `bank-invite:${invite.id}`, {
    redirectUri: oauthRedirectUri(),
  });
  return { linkToken };
}

export async function completeInviteConnection(
  token: string,
  publicToken: string,
  metadata: { institutionId?: string; institutionName?: string; accounts?: unknown[]; linkSessionId?: string },
): Promise<{ ok: true; institutionName: string | null; accountCount: number }> {
  // Status re-check happens BEFORE the exchange: a revoked/expired invite
  // never spends the public token, so no Plaid Item is created (nothing to
  // orphan-clean).
  const invite = await loadLiveInvite(token);
  if (invite.kind === 'repair') throw AppError.badRequest('This link repairs an existing connection — nothing to exchange');

  const plaidConnection = await import('./plaid-connection.service.js');
  // Attribute the connection to the INVITING staff user: createConnection's
  // dedup, orphan guard, and visibility math all work unchanged, and the
  // item shows up in the inviter's Bank Connections for mapping.
  const result = await plaidConnection.createConnection(invite.createdBy, publicToken, {
    ...metadata,
    source: 'client_invite',
    // Scope the duplicate-account guard to the invited client's tenant. This
    // path matters most: the person clicking the link is the client, who is
    // the one most likely to re-connect a bank the firm already has.
    tenantId: invite.tenantId,
  });

  const accountCount = Array.isArray(metadata.accounts) ? metadata.accounts.length : 0;
  await db.update(bankConnectInvites).set({
    status: 'connected',
    connectedAt: invite.connectedAt ?? new Date(),
    connectedPlaidItemId: invite.connectedPlaidItemId ?? (result.item?.id ?? null),
    connectionsCount: invite.connectionsCount + 1,
    updatedAt: new Date(),
  }).where(eq(bankConnectInvites.id, invite.id));

  await auditLog(invite.tenantId, 'update', 'bank_connect_invite', invite.id, null, {
    action: 'connected',
    institutionName: metadata.institutionName ?? null,
    plaidItemId: result.item?.id ?? null,
    isExisting: result.isExisting ?? false,
  }, invite.createdBy);

  // Best-effort inviter notification — the connection is already saved, so
  // a mail failure must never surface to the client.
  if (invite.createdByEmail) {
    try {
      const firmName = await firmNameFor(invite.tenantId, invite.companyId);
      const mailer = await getMailer();
      // recipientName is staff-entered but institutionName comes from Plaid
      // metadata the CLIENT's Link session produced — treat both as text.
      const subject = safeSubjectSegment(`${invite.recipientName} connected a bank account`);
      const body = `${invite.recipientName} connected ${accountCount || 'their'} account${accountCount === 1 ? '' : 's'}` +
        `${metadata.institutionName ? ` at ${metadata.institutionName}` : ''} using your invite (${firmName}).\n\n` +
        `Open Banking → Bank Connections in MyBooks to map the new accounts to the books.`;
      await mailer.send(invite.createdByEmail, subject, `<p>${escapeHtml(body).replace(/\n\n/g, '</p><p>')}</p>`, body);
      await recordStaffEmail({
        tenantId: invite.tenantId, kind: 'bank_connect_invite_connected', subject,
        recipientUserIds: [invite.createdBy],
        sourceEntityType: 'bank_connect_invite', sourceEntityId: invite.id,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[bank-connect] inviter notification failed:', err instanceof Error ? err.message : err);
    }
  }

  return { ok: true, institutionName: metadata.institutionName ?? null, accountCount };
}

/**
 * Public completion for a repair invite. Link update mode already fixed the
 * credentials at Plaid — there is no token to exchange. We kick a sync,
 * whose success self-heals the item's error status (same path as the staff
 * Fix Now button); if Plaid is still settling, the scheduler's next pass
 * finishes the healing.
 */
export async function completeInviteRepair(token: string): Promise<{ ok: true; institutionName: string | null; healthy: boolean }> {
  const invite = await loadLiveInvite(token);
  if (invite.kind !== 'repair' || !invite.repairPlaidItemId) {
    throw AppError.badRequest('This link is not a repair link');
  }
  const item = await db.query.plaidItems.findFirst({ where: eq(plaidItems.id, invite.repairPlaidItemId) });
  if (!item || item.itemStatus === 'removed') {
    throw AppError.badRequest('This bank connection no longer exists. Ask your accountant for a new connect link.');
  }

  let healthy = false;
  try {
    const { syncItem } = await import('./plaid-sync.service.js');
    await syncItem(invite.repairPlaidItemId);
    healthy = true;
  } catch {
    // Sync still failing right after repair — leave the error state for the
    // scheduler; the client's part is done either way.
  }

  await db.update(bankConnectInvites).set({
    status: 'connected',
    connectedAt: invite.connectedAt ?? new Date(),
    connectionsCount: invite.connectionsCount + 1,
    updatedAt: new Date(),
  }).where(eq(bankConnectInvites.id, invite.id));

  await auditLog(invite.tenantId, 'update', 'bank_connect_invite', invite.id, null, {
    action: 'repaired', plaidItemId: invite.repairPlaidItemId,
    institutionName: item.institutionName, syncHealthy: healthy,
  }, invite.createdBy);

  // Best-effort inviter notification, same contract as the connect path.
  if (invite.createdByEmail) {
    try {
      const firmName = await firmNameFor(invite.tenantId, invite.companyId);
      const mailer = await getMailer();
      const bank = item.institutionName || 'their bank';
      // Same treatment as the connect path: institutionName is Plaid metadata
      // from the client's Link session, recipientName is staff-entered text.
      const subject = safeSubjectSegment(`${invite.recipientName} fixed the ${bank} connection`);
      const body = `${invite.recipientName} updated their bank login for ${bank} (${firmName}).` +
        (healthy ? ' The connection is syncing again.' : ' The next scheduled sync will confirm the repair.');
      await mailer.send(invite.createdByEmail, subject, `<p>${escapeHtml(body)}</p>`, body);
      await recordStaffEmail({
        tenantId: invite.tenantId, kind: 'bank_connect_invite_repaired', subject,
        recipientUserIds: [invite.createdBy],
        sourceEntityType: 'bank_connect_invite', sourceEntityId: invite.id,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[bank-connect] repair notification failed:', err instanceof Error ? err.message : err);
    }
  }

  return { ok: true, institutionName: item.institutionName, healthy };
}
