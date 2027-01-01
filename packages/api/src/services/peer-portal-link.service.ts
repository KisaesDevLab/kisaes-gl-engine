// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Where a client's emailed "sign in" link should go. A client whose books are
// shown inside the firm's own portal (the vibe_pm peer) should land there, not
// on a second portal with another sign-in.

import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  companies, firmPeers, firms, pmClientLinks, portalContactCompanies, portalContacts,
  portalSettingsPerCompany, tenantFirmAssignments,
} from '../db/schema/index.js';
import { PEER_PROVIDER } from './peer-token.service.js';

/** The peer's Bookkeeping page, or null when its issuer is not a web address
 *  (the issuer is free text in Firm Settings). */
function bookkeepingUrl(issuer: string): URL | null {
  try {
    const url = new URL(`${issuer.replace(/\/+$/, '')}/bookkeeping`);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * The link for an email to `contactId` about `companyIds`, or null for the
 * MyBooks portal. Every company must have an active link for that contact (the
 * rules of resolveLink in peer-portal.service) and the firm's peer must be on.
 */
export async function peerPortalLink(
  tenantId: string,
  contactId: string,
  companyIds: string[],
): Promise<string | null> {
  const wanted = [...new Set(companyIds)];
  if (wanted.length === 0) return null;
  const rows = await db
    .select({ companyId: pmClientLinks.companyId, pmClientId: pmClientLinks.pmClientId, issuer: firmPeers.issuer })
    .from(pmClientLinks)
    .innerJoin(firms, and(eq(firms.id, pmClientLinks.firmId), eq(firms.isActive, true)))
    .innerJoin(firmPeers, and(
      eq(firmPeers.firmId, pmClientLinks.firmId),
      eq(firmPeers.provider, PEER_PROVIDER),
      eq(firmPeers.isEnabled, true),
    ))
    .innerJoin(tenantFirmAssignments, and(
      eq(tenantFirmAssignments.firmId, pmClientLinks.firmId),
      eq(tenantFirmAssignments.tenantId, pmClientLinks.tenantId),
      eq(tenantFirmAssignments.isActive, true),
    ))
    .innerJoin(companies, and(
      eq(companies.id, pmClientLinks.companyId),
      eq(companies.tenantId, pmClientLinks.tenantId),
    ))
    .innerJoin(portalContacts, and(
      eq(portalContacts.id, pmClientLinks.contactId),
      eq(portalContacts.tenantId, pmClientLinks.tenantId),
      eq(portalContacts.status, 'active'),
    ))
    .innerJoin(portalContactCompanies, and(
      eq(portalContactCompanies.contactId, pmClientLinks.contactId),
      eq(portalContactCompanies.companyId, pmClientLinks.companyId),
    ))
    .leftJoin(portalSettingsPerCompany, eq(portalSettingsPerCompany.companyId, pmClientLinks.companyId))
    .where(and(
      eq(pmClientLinks.tenantId, tenantId),
      eq(pmClientLinks.contactId, contactId),
      inArray(pmClientLinks.companyId, wanted),
      or(isNull(portalSettingsPerCompany.paused), eq(portalSettingsPerCompany.paused, false)),
    ));
  const linked = new Set(rows.map((r) => r.companyId));
  if (!wanted.every((id) => linked.has(id))) return null;
  const url = bookkeepingUrl(rows[0]!.issuer);
  if (!url) return null;
  // Name the client only when there is one it can be: about several companies,
  // or one company linked for two clients, the portal lets the person choose.
  const clients = new Set(rows.map((r) => r.pmClientId));
  if (clients.size === 1) url.searchParams.set('client', [...clients][0]!);
  return url.toString();
}

/** The peer of the firm that manages this tenant now, on or off. */
export async function peerPageForTenant(tenantId: string): Promise<{ page: URL; isEnabled: boolean } | null> {
  const [row] = await db
    .select({ issuer: firmPeers.issuer, isEnabled: firmPeers.isEnabled })
    .from(tenantFirmAssignments)
    .innerJoin(firms, and(eq(firms.id, tenantFirmAssignments.firmId), eq(firms.isActive, true)))
    .innerJoin(firmPeers, and(
      eq(firmPeers.firmId, tenantFirmAssignments.firmId),
      eq(firmPeers.provider, PEER_PROVIDER),
    ))
    .where(and(eq(tenantFirmAssignments.tenantId, tenantId), eq(tenantFirmAssignments.isActive, true)))
    .limit(1);
  const page = row && bookkeepingUrl(row.issuer);
  return page ? { page, isEnabled: row.isEnabled } : null;
}
