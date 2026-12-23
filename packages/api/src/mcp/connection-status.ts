// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// What stands between one person and a working MCP connection, for the page
// that helps them connect. The client answers come from the same code a tool
// call runs (getUserCompanies, openClient, assertGuards), so the page never
// says "ready" for a client a call would refuse.

import { inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { companies } from '../db/schema/index.js';
import { companyAiOptIn } from '../services/ai-consent.service.js';
import { mcpResourceUrl } from '../services/oauth.service.js';
import { classifyIpLiteral } from '../utils/url-safety.js';
import { getUserCompanies, openClient } from './context.js';
import { describeFailure } from './failures.js';
import { assertGuards } from './guards.js';

export type McpCheckCode =
  | 'mcp_off' | 'oauth_off' | 'address_not_public' | 'address_tailnet'
  | 'no_clients' | 'mcp_off_every_client' | 'no_client_opens'
  | 'ai_system_off' | 'ai_disclosure' | 'ai_consent_every_client'
  | 'staff_ip_allowlist';

export interface McpCheck {
  code: McpCheckCode;
  /** blocks: nothing connects or works; practice: only the Practice tools are refused; check: this server cannot tell. */
  severity: 'blocks' | 'practice' | 'check';
}

export interface McpReachRow {
  id: string;
  name: string;
  role: string;
  reachable: boolean;
  /** Why a call to this client is refused; null when it is not. */
  reason: string | null;
  practice: boolean;
  /** Why Practice tools are refused here although the client is reachable. */
  practiceReason: string | null;
}

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.intranet', '.home', '.corp', '.private', '.home.arpa', '.test', '.invalid', '.example'];

/**
 * Judges the address by its spelling only. 'ok' means it looks public, not
 * that it answers from the internet: a server cannot see that from inside.
 */
export function addressCheck(raw: string): 'ok' | 'address_not_public' | 'address_tailnet' {
  let url: URL;
  try { url = new URL(raw); } catch { return 'address_not_public'; }
  if (url.protocol !== 'https:') return 'address_not_public';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return classifyIpLiteral(host) === 'public' ? 'ok' : 'address_not_public';
  if (!host.includes('.') || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return 'address_not_public';
  // A Tailscale name is private unless Funnel publishes it.
  return host.endsWith('.ts.net') ? 'address_tailnet' : 'ok';
}

export async function connectionStatus(userId: string, opts: { limit: number; offset: number }) {
  const [config, aiCfg, all] = await Promise.all([
    db.query.mcpConfig.findFirst(), db.query.aiConfig.findFirst(), getUserCompanies(userId),
  ]);
  const checks: McpCheck[] = [];
  if (config?.isEnabled !== true) checks.push({ code: 'mcp_off', severity: 'blocks' });
  if (config?.oauthEnabled !== true) checks.push({ code: 'oauth_off', severity: 'blocks' });
  const address = mcpResourceUrl();
  const addressResult = addressCheck(address);
  if (addressResult !== 'ok') checks.push({ code: addressResult, severity: addressResult === 'address_tailnet' ? 'check' : 'blocks' });
  // The allowlist guards /mcp too, and the calls come from the AI service's servers (app.ts).
  if (process.env['STAFF_IP_ALLOWLIST_ENFORCED'] === '1') checks.push({ code: 'staff_ip_allowlist', severity: 'check' });

  const rows: McpReachRow[] = [];
  for (const company of all.slice(opts.offset, opts.offset + opts.limit)) {
    const row: McpReachRow = { id: company.id, name: company.name, role: company.role, reachable: false, reason: null, practice: false, practiceReason: null };
    try {
      const client = await openClient(company, userId);
      row.reachable = true;
      try {
        await assertGuards(client, userId, { flags: [] }, { write: false });
        row.practice = true;
      } catch (err) {
        row.practiceReason = describeFailure(err).message;
      }
    } catch (err) {
      row.reason = describeFailure(err).message;
    }
    rows.push(row);
  }

  const switchedOn = all.filter((c) => c.mcpEnabled);
  if (all.length === 0) checks.push({ code: 'no_clients', severity: 'blocks' });
  else if (switchedOn.length === 0) checks.push({ code: 'mcp_off_every_client', severity: 'blocks' });
  else if (!rows.some((r) => r.reachable) && !(await opensAny(switchedOn, userId))) checks.push({ code: 'no_client_opens', severity: 'blocks' });

  if (aiCfg?.isEnabled !== true) checks.push({ code: 'ai_system_off', severity: 'practice' });
  else if (!aiCfg.adminDisclosureAcceptedAt) checks.push({ code: 'ai_disclosure', severity: 'practice' });
  else if (switchedOn.length > 0) {
    const consent = await db.select({ id: companies.id, aiEnabled: companies.aiEnabled, version: companies.aiDisclosureVersion })
      .from(companies).where(inArray(companies.id, switchedOn.map((c) => c.id)));
    if (!consent.some((c) => companyAiOptIn(aiCfg, c).allowed)) checks.push({ code: 'ai_consent_every_client', severity: 'practice' });
  }
  return { address, checks, clients: rows, total: all.length, limit: opts.limit, offset: opts.offset };
}

/** Whether at least one client opens. Stops at the first, which is nearly always the first one tried. */
async function opensAny(candidates: Awaited<ReturnType<typeof getUserCompanies>>, userId: string): Promise<boolean> {
  for (const company of candidates) {
    try {
      await openClient(company, userId);
      return true;
    } catch {
      // Refused (hidden accounts, access removed): try the next one.
    }
  }
  return false;
}
