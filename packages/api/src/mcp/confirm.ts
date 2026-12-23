// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Two-step tools: preview first, then the same call again with a one-time
// code. For tools that post to the ledger, contact a client or create one.
//
// What this gives: the change that runs is exactly the one previewed (same
// person, credential, tool, client and arguments, and unchanged data), once,
// within ten minutes. What it does NOT give: proof that a person agreed. The
// AI receives the code and could send it back without asking anyone. The
// owner chose this knowingly (2026-12-23); do not describe it as approval.

import crypto from 'crypto';
import { sql } from 'drizzle-orm';
import type { McpAuthContext } from '@kis-books/shared';
import { db } from '../db/index.js';
import { canonicalize } from '../utils/canonical-json.js';
import { principalOf } from './context.js';
import { assertUnderCap, reserveOne } from './daily-cap.js';
import { CONFIRM_ARG, McpToolError, type TwoStep } from './registry.js';

const CODE_MINUTES = 10;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
/** Hash of a JSON value, whatever the order of its keys. */
const hashJson = (value: unknown) => sha256(canonicalize(JSON.parse(JSON.stringify(value ?? null))));

export interface ConfirmBinding {
  auth: McpAuthContext;
  toolName: string;
  /** null for a tool that runs in no client. */
  client: { tenantId: string; companyId: string } | null;
}

async function issueCode(b: ConfirmBinding, argsHash: string, stateHash: string): Promise<string> {
  await db.execute(sql`DELETE FROM mcp_confirmations WHERE expires_at < now() - interval '1 day'`);
  const code = `cfm_${crypto.randomBytes(24).toString('base64url')}`;
  await db.execute(sql`
    INSERT INTO mcp_confirmations (code_hash, user_id, tenant_id, company_id, principal, tool_name, args_hash, state_hash, expires_at)
    VALUES (${sha256(code)}, ${b.auth.userId}, ${b.client?.tenantId ?? null}, ${b.client?.companyId ?? null},
      ${principalOf(b.auth)}, ${b.toolName}, ${argsHash}, ${stateHash}, now() + make_interval(mins => ${CODE_MINUTES}))`);
  return code;
}

/**
 * Spends the code and returns the state hash it was issued for. One UPDATE
 * decides, so of two parallel confirms exactly one goes on. A code sent with
 * the wrong arguments is refused but not spent. Other open codes for the very
 * same call are spent with it: two previews of one request must not send or
 * post it twice.
 */
async function claimCode(b: ConfirmBinding, code: string, argsHash: string): Promise<string> {
  const codeHash = sha256(code);
  const byMe = sql`user_id = ${b.auth.userId} AND principal = ${principalOf(b.auth)}`;
  const mine = sql`code_hash = ${codeHash} AND ${byMe}`;
  const sameCall = sql`tool_name = ${b.toolName} AND company_id IS NOT DISTINCT FROM ${b.client?.companyId ?? null}::uuid AND args_hash = ${argsHash}`;
  // Every code of the call is locked first, in one order, so two parallel confirms with twin codes cannot both go on.
  const claimed = await db.execute<{ state_hash: string; is_this: boolean }>(sql`
    WITH twins AS (
      SELECT code_hash FROM mcp_confirmations
      WHERE ${byMe} AND ${sameCall} AND used_at IS NULL AND expires_at > now()
      ORDER BY code_hash FOR UPDATE
    )
    UPDATE mcp_confirmations SET used_at = now()
    WHERE code_hash IN (SELECT code_hash FROM twins) AND ${codeHash} IN (SELECT code_hash FROM twins)
    RETURNING state_hash, code_hash = ${codeHash} AS is_this`);
  const spent = claimed.rows.find((r) => r.is_this);
  if (spent) return spent.state_hash;

  const found = (await db.execute<{ used: boolean; expired: boolean; same_call: boolean }>(sql`
    SELECT used_at IS NOT NULL AS used, expires_at <= now() AS expired, (${sameCall}) AS same_call
    FROM mcp_confirmations WHERE ${mine}`)).rows[0];
  const again = `Call the tool without ${CONFIRM_ARG} to see a new preview.`;
  if (!found) throw new McpToolError('CONFIRM_INVALID', `This confirmation code is not valid for this connection. Nothing was changed. ${again}`);
  if (found.used) throw new McpToolError('CONFIRM_USED', `This confirmation code was already used, so this call did nothing. Check whether the earlier call went through before you try again. ${again}`);
  if (found.expired) throw new McpToolError('CONFIRM_EXPIRED', `This confirmation code has expired (it lasts ${CODE_MINUTES} minutes). Nothing was changed. ${again}`);
  throw new McpToolError('CONFIRM_MISMATCH', `This confirmation code belongs to a different call: the tool, client and arguments must be the same as in the preview. Nothing was changed. ${again}`);
}

export interface TwoStepOutcome {
  result: unknown;
  /** Written to the request log instead of the result, which holds the code. */
  logSummary?: string;
}

/**
 * Runs one call of a two-step tool. `args` are the parsed arguments without
 * the client's company_id (the binding holds the client). `onRun` is called
 * right before the handler: from then on something may have changed.
 */
export async function runTwoStep<Ctx>(
  step: TwoStep<Ctx>, binding: ConfirmBinding, args: Record<string, unknown>, ctx: Ctx,
  handler: (params: Record<string, unknown>, ctx: Ctx) => Promise<unknown>, onRun: () => void,
): Promise<TwoStepOutcome> {
  const { [CONFIRM_ARG]: code, ...params } = args;
  const who = { userId: binding.auth.userId, client: binding.client };
  if (step.cap) await assertUnderCap(step.cap, who);

  const read = async () => {
    // One id by type: a tool cannot name a list of people.
    const recipient = await step.recipient?.(params, ctx);
    const preview = await step.preview(params, ctx);
    return { recipient, show: preview.show, hash: hashJson({ show: preview.show, state: preview.state, recipient }) };
  };
  const argsHash = hashJson(params);

  // Some clients send '' for an argument they leave out: that is a first call.
  if (typeof code !== 'string' || code === '') {
    const seen = await read();
    const issued = await issueCode(binding, argsHash, seen.hash);
    return {
      result: {
        done: false,
        preview: seen.show,
        ...(seen.recipient ? { recipient_contact_id: seen.recipient } : {}),
        next_step: `Nothing has been changed or sent. Show this preview to the user. Only if they agree, call ${binding.toolName} again with the same arguments plus ${CONFIRM_ARG}.`,
        expires_in_minutes: CODE_MINUTES,
        [CONFIRM_ARG]: issued,
      },
      logSummary: 'Preview shown, confirmation code issued',
    };
  }

  const previewedHash = await claimCode(binding, code, argsHash);
  if ((await read()).hash !== previewedHash) {
    throw new McpToolError('CHANGED_SINCE_PREVIEW', `The data changed after the preview, so nothing was done. Call the tool without ${CONFIRM_ARG} to see the new preview.`);
  }
  if (step.cap) await reserveOne(step.cap, who);
  onRun();
  return { result: await handler(params, ctx) };
}
