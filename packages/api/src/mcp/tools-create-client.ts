// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A new client file, over MCP. Mirrors POST /auth/create-client: not in
// desktop mode, a person's own sign-in (no API key), practice staff only.
//
// The route also wants the accountant or bookkeeper role in the client the
// session is in. There is no such client here, so the rule is (owner
// decision 2026-12-23): a super admin, or an active member of the firm the
// new client goes to who holds one of those roles, with active access, in
// at least one client that firm manages. A client-type user never may, not
// even one marked super admin. Stricter than the app: a read-only member of
// the firm (firm_readonly) may not either.
//
// The dispatcher checks only the scope, the sign-in and the daily limit for
// a tool that runs in no client, so allowed() below is the whole gate. It
// runs in the preview (again at the confirmation) and in the handler.

import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { APPLIANCE_FIRM_NAME, BUSINESS_TYPE_OPTIONS, entityTypes } from '@kis-books/shared';
import { db } from '../db/index.js';
import { firmUsers, tenantFirmAssignments, userTenantAccess, users } from '../db/schema/index.js';
import { isDesktop } from '../desktop/profile.js';
import { createClientTenantOrNothing } from '../services/auth.service.js';
import { listOptions } from '../services/coa-templates.service.js';
import { assertPracticeStaffForNewClient, findFirmForNewClient } from '../services/firm-provisioning.service.js';
import { containsMatchText, matchScore, normalizeMatchText } from '../utils/fuzzy-match.js';
import { getUserCompanies } from './context.js';
import { McpToolError, NEW_CLIENTS, optBool, optId, optText, userTwoStepTool } from './registry.js';

const ROLES = ['accountant', 'bookkeeper'];
const DEFAULT_BUSINESS_TYPE = 'general_business';
const MAX_SIMILAR = 10;

const ENTITY_LABELS: Record<(typeof entityTypes)[number], string> = {
  sole_prop: 'Sole proprietorship', single_member_llc: 'Single-member LLC', s_corp: 'S corporation', c_corp: 'C corporation', partnership: 'Partnership',
};

/** Whether the person is accountant or bookkeeper, with active access, in a client this firm manages. */
async function worksInClientOf(userId: string, firmId: string): Promise<boolean> {
  const rows = await db.select({ tenantId: userTenantAccess.tenantId }).from(userTenantAccess)
    .innerJoin(tenantFirmAssignments, and(
      eq(tenantFirmAssignments.tenantId, userTenantAccess.tenantId), eq(tenantFirmAssignments.isActive, true), eq(tenantFirmAssignments.firmId, firmId),
    ))
    .where(and(eq(userTenantAccess.userId, userId), eq(userTenantAccess.isActive, true), inArray(userTenantAccess.role, ROLES)));
  if (rows.length === 0) return false;
  // And as MCP sees the person there: the home client goes by users.role, and an excluded company does not count.
  const managed = new Set(rows.map((r) => r.tenantId));
  return (await getUserCompanies(userId)).some((c) => managed.has(c.tenantId) && ROLES.includes(c.role));
}

/** An active member of the firm who does more than look. */
async function worksForFirm(userId: string, firmId: string): Promise<boolean> {
  const rows = await db.select({ id: firmUsers.id }).from(firmUsers).where(and(
    eq(firmUsers.userId, userId), eq(firmUsers.firmId, firmId), eq(firmUsers.isActive, true), inArray(firmUsers.firmRole, ['firm_admin', 'firm_staff']),
  ));
  return rows.length > 0;
}

/** Who may create a client, and for which firm. Changes nothing; throws to refuse. */
async function allowed(userId: string, firmId: string | undefined) {
  if (isDesktop()) throw new McpToolError('NOT_IN_DESKTOP', 'Client companies of a practice cannot be created in the desktop app.');
  const [user] = await db.select({ userType: users.userType, isSuperAdmin: users.isSuperAdmin }).from(users).where(eq(users.id, userId));
  if (!user || user.userType !== 'staff') throw new McpToolError('PRACTICE_STAFF_ONLY', 'Only practice staff can create client companies.');
  const isSuperAdmin = user.isSuperAdmin === true;
  await assertPracticeStaffForNewClient({ userId, userType: user.userType, isSuperAdmin });
  const firm = await findFirmForNewClient(userId, isSuperAdmin, firmId);
  if (!isSuperAdmin && firm && !(await worksForFirm(userId, firm.id))) {
    throw new McpToolError('FIRM_ROLE_REQUIRED', `Your membership of ${firm.name} is read-only, so you cannot create a client for it.`);
  }
  if (!isSuperAdmin && !(firm && await worksInClientOf(userId, firm.id))) {
    throw new McpToolError('ROLE_REQUIRED', `To create a client for ${firm?.name ?? 'this firm'} you need the accountant or bookkeeper role in at least one client it manages.`);
  }
  return { isSuperAdmin, firm };
}

/** The business type (starting chart) by its value or label, from the list the app's form offers. */
async function businessType(asked: string | undefined): Promise<{ value: string; label: string }> {
  const stored = await listOptions();
  const options: ReadonlyArray<{ value: string; label: string }> = stored.length > 0 ? stored : BUSINESS_TYPE_OPTIONS;
  const wanted = (asked?.trim() || DEFAULT_BUSINESS_TYPE).toLowerCase();
  const found = options.find((o) => o.value.toLowerCase() === wanted || o.label.toLowerCase() === wanted);
  if (!found) {
    throw new McpToolError('BUSINESS_TYPE_UNKNOWN', 'There is no such business type. Use one of these values.', {
      business_types: options.map((o) => ({ value: o.value, label: o.label })),
    });
  }
  return { value: found.value, label: found.label };
}

const LEGAL_WORDS = /\b(llc|llp|lp|pllc|pc|inc|incorporated|corp|corporation|co|company|ltd|limited|the)\b/g;

function coreName(name: string): string {
  const all = normalizeMatchText(name);
  return normalizeMatchText(all.replace(LEGAL_WORDS, ' ')) || all;
}

/** Clients the person can already open whose name is close to this one. No other name is ever compared. */
async function similarClients(userId: string, name: string): Promise<string[]> {
  const wanted = coreName(name);
  const scored = (await getUserCompanies(userId)).map((c) => {
    const other = coreName(c.name);
    const contains = Math.min(wanted.length, other.length) >= 4 && (containsMatchText(wanted, other) || containsMatchText(other, wanted));
    return { name: c.name, score: wanted === other ? 1 : contains ? 0.99 : matchScore(wanted, other) };
  });
  return [...new Set(scored.filter((s) => s.score >= 0.6)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).map((s) => s.name))];
}

userTwoStepTool('create_client', {
  title: 'Create a client company',
  description: 'Creates a new, empty client file managed by your firm: the company and its starting chart of accounts. You get accountant access to it, and so do the firm\'s admins. '
    + 'It invites nobody, contacts nobody and enters no transactions. The new client starts with MCP and AI turned off, so no other tool can work in it until people turn them on in the app. '
    + `At most ${NEW_CLIENTS.limit} a day per person.`,
  input: {
    name: z.string().trim().min(1).max(255).describe('The client\'s company name'),
    entity_type: z.enum(entityTypes).describe('How the business is organized. Ask the user; it decides the owner equity accounts'),
    business_type: optText(`The kind of business, which picks the starting chart of accounts (default ${DEFAULT_BUSINESS_TYPE}). An unknown value is refused with the list`),
    system_accounts_only: optBool('true to start with only the required system accounts instead of the full chart'),
    firm_id: optId('The firm that will manage the client. Needed when you belong to several; the refusal lists yours'),
  },
  scope: 'practice', signedInOnly: true, cap: NEW_CLIENTS,
  preview: async (p, ctx) => {
    const { firm } = await allowed(ctx.auth.userId, p.firm_id);
    const business = await businessType(p.business_type);
    const similar = await similarClients(ctx.auth.userId, p.name);
    return {
      show: {
        what: 'Create a new client company', name: p.name,
        entity_type: ENTITY_LABELS[p.entity_type], business_type: business.label,
        chart_of_accounts: p.system_accounts_only ? 'Required system accounts only' : 'Full starting chart for this business type',
        // No firm yet: the first super admin on a new install.
        firm: firm ? { id: firm.id, name: firm.name } : { id: null, name: APPLIANCE_FIRM_NAME },
        your_access: 'accountant', mcp_access: 'off', ai_consent: 'off',
        similar_clients: {
          total: similar.length, names: similar.slice(0, MAX_SIMILAR),
          note: 'Compared only with clients you can open.',
        },
      },
      state: business.value,
    };
  },
  handler: async (p, ctx) => {
    const { firm, isSuperAdmin } = await allowed(ctx.auth.userId, p.firm_id);
    const business = await businessType(p.business_type);
    const made = await createClientTenantOrNothing(ctx.auth.userId, {
      companyName: p.name, entityType: p.entity_type, businessType: business.value, systemAccountsOnly: p.system_accounts_only, firmId: firm?.id,
    }, { isSuperAdmin, via: 'mcp' });
    return {
      created: true, company_id: made.companyId, name: made.tenantName, firm: { id: made.firmId, name: made.firmName },
      your_access: 'accountant', mcp_access: 'off', ai_consent: 'off',
      next_steps: [
        `MCP is off for this client. An admin of ${made.firmName} or a super admin has to turn it on in the app (the firm page, MCP access) before any tool here can open the client.`,
        'The Practice tools also need the client\'s AI consent, which is accepted in the app in the company\'s AI settings.',
      ],
    };
  },
});
