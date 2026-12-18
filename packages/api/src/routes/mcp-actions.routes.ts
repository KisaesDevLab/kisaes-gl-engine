// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * AI connection Activity (U-300, mcp-store-v1).
 *
 *   /api/v1/mcp-settings   GET, PUT       the company's MCP switches (session; PUT needs team_management)
 *   /api/v1/mcp-actions    POST           propose (agent)
 *                          GET            list (session: the company; agent: its own rows)
 *     /{id}                GET            one row with its payload
 *     /{id}/claim|release  POST           a person opens it in a form / closes the form (session)
 *     /{id}/accept|reject  POST           a person decides (session)
 *     /{id}/apply|fail     POST           the agent starts applying / reports a failure (agent, own row)
 *     /{id}/interrupt      POST           applying -> interrupted, outcome unknown (agent, own row; mcp-undo-v1)
 *     /{id}/undo/start     POST           done | undo_partial -> undoing (session; mcp-undo-v1)
 *     /{id}/undo/finish    POST           undoing -> undone | undo_partial (session; mcp-undo-v1)
 *     /after-restore       POST           accepted | applying -> interrupted; connections confirm again (session, team_management)
 *
 * Session routes refuse every API key (403 SESSION_AUTH_REQUIRED) and agents
 * (403 AGENT_NOT_ALLOWED). Agent routes refuse people (403 MCP_AGENT_ONLY).
 * Agents reach only the rows of their own connection (another row is 404).
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { authenticate, requireSessionAuth } from '../middleware/auth.js';
import { requireTenantCapability } from '../middleware/firm-capabilities.js';
import { validate } from '../middleware/validate.js';
import { companyContext } from '../middleware/company.js';
import { describe } from '../middleware/describe.js';
import { AppError } from '../utils/errors.js';
import { isAgentPrincipal, refuseAgentPrincipal } from '../services/principal-context.js';
import { db } from '../db/index.js';
import * as store from '../services/mcp-store.service.js';

function noClient(req: Request, _res: Response, next: NextFunction): void {
  if (req.userType === 'client') throw AppError.notFound('Not found');
  next();
}
const human = [requireSessionAuth, refuseAgentPrincipal, noClient];
const admin = [...human, requireTenantCapability('team_management', 'Only the Admin can change AI connection settings')];

function agentOnly(req: Request, _res: Response, next: NextFunction): void {
  if (!isAgentPrincipal(req)) throw AppError.forbidden('Only an AI connection proposes or applies changes.', 'MCP_AGENT_ONLY');
  next();
}

/** 256 KB per proposal (plan §7), whatever the global JSON limit. */
function proposeSize(req: Request, _res: Response, next: NextFunction): void {
  const declared = Number(req.headers['content-length'] ?? NaN);
  const size = Number.isFinite(declared) ? declared : Buffer.byteLength(JSON.stringify(req.body ?? null), 'utf8');
  if (size > store.MCP_PROPOSE_MAX_BYTES) {
    throw new AppError(413, 'This change is too large (256 KB at most).', 'MCP_PAYLOAD_TOO_LARGE');
  }
  next();
}

const idParams = z.object({ id: z.string().uuid() });
function idOf(req: Request): string {
  const id = req.params['id']!;
  if (!z.string().uuid().safeParse(id).success) throw AppError.notFound('Change not found');
  return id;
}

// ── Schemas ──────────────────────────────────────────────────────────

const reviewSchema = z.object({ create: z.boolean(), edit: z.boolean(), deleteVoid: z.boolean(), sendPrint: z.boolean() });
const settingsView = z.object({
  enabled: z.boolean(), read: z.boolean(), create: z.boolean(), edit: z.boolean(), deleteVoid: z.boolean(), sendPrint: z.boolean(),
  review: reviewSchema,
  generation: z.string().describe('bigint as text; rises on every settings or connection change and on after-restore (restore detection). "0" before the first.'),
  deleteVoidAvailable: z.boolean().describe('false until the engine reports txn-reinstate-v1; deleteVoid cannot be turned on before.'),
});
export const settingsInputSchema = z.object({
  enabled: z.boolean().optional(), read: z.boolean().optional(), create: z.boolean().optional(), edit: z.boolean().optional(),
  deleteVoid: z.boolean().optional(), sendPrint: z.boolean().optional(), review: reviewSchema.partial().strict().optional(),
}).strict();

const stepView = z.object({
  method: z.string(), path: z.string().describe('Concrete path; a segment {step:N} is the first entity id step N recorded.'),
  template: z.string().describe('The MCP_AGENT_RULES row it matched.'),
  cls: z.enum(['read', 'create', 'edit', 'deleteVoid', 'sendPrint']), stepKind: z.enum(['ledger', 'setIdem', 'none']),
  contentType: z.enum(['json', 'multipart', 'none']),
  bodySha256: z.string().describe('SHA-256 hex of the exact body bytes (none: of the empty string; multipart: of the canonical {"v":1,"fields":[[name,value]...sorted],"file":"<fileSha256>"} JSON text).'),
  fileSha256: z.string().nullable().optional().describe('Multipart (E2/S2): SHA-256 of the file bytes.'),
  beforeUnavailable: z.literal(true).optional().describe('Security review 2 (M8): this step names an existing record whose old values are not in `before`; the review says "Old values not available".'),
  fileFields: z.record(z.string()).nullable().optional().describe('Multipart (E2/S2): the non-file form fields bound with the file (where it goes: attachableType, attachableId).'),
  body: z.string().nullable().optional().describe('The exact body text to send; only on one row reads.'),
  fileName: z.string().nullable(),
});
const actionView = z.object({
  id: z.string().uuid(), connectionId: z.string().uuid(),
  status: z.enum(store.MCP_STATUSES), classes: z.array(z.string()),
  summary: z.string().nullable(), steps: z.array(stepView).nullable(),
  payload: z.string().nullable().optional().describe('Engine-built JSON text {summary, steps:[{method, path, body, file}], before}; the Waiting detail renders only this.'),
  payloadSha256: z.string().describe('SHA-256 hex of payload (UTF-8); Accept sends it back.'),
  before: z.string().nullable().optional().describe('Engine-built JSON text (S3): the record named by the first edit or Delete/Void step as read at propose time, flat, in the edit body shape (the fields the edit sets; header fields for a void or inactivate). Agents see tax IDs and bank numbers as <field>Last4.'),
  reason: z.string().nullable(), refusedReason: z.string().nullable(),
  reviewForced: z.enum(store.MCP_REVIEW_FORCED).nullable().describe('mcp-pra3-v1: set when a rule makes this change wait for a person '
    + 'whatever the review switches say: contact_email (it sets or changes a contact\'s email address) or ai_created_contact (it pays, or '
    + 'records a payable or refund to, a contact an AI connection created and no person has saved since). Null otherwise and on older rows.'),
  nextStep: z.number().int(),
  stepsDone: z.array(z.object({ step: z.number().int(), entityType: z.string().nullable(), entityIds: z.array(z.string().uuid()) })),
  claimedBy: z.string().uuid().nullable(), claimedAt: z.string().nullable(),
  acceptedBy: z.string().uuid().nullable(), acceptedAt: z.string().nullable(),
  createdAt: z.string().nullable(), updatedAt: z.string().nullable(),
  hidden: z.boolean().describe('S7: the row touches an account hidden from the viewer; summary, steps, payload and before are null.'),
  undo: z.object({
    state: z.string(),
    entities: z.array(z.object({ step: z.number().int(), entityId: z.string().uuid(), reversed: z.boolean(), kind: z.enum(['compensation', 'undo']).nullable() })),
    cannotUndo: z.array(z.object({ step: z.number().int(), code: z.enum(['MCP_UNDO_EMAIL', 'MCP_UNDO_NO_ROUTE', 'MCP_UNDO_NO_ENTITY'])
      .describe('MCP_UNDO_NO_ENTITY (mcp-pra3-v1): a done ledger step that recorded no entity; the row is never undone while it is listed.') })),
  }).nullable().optional().describe('mcp-undo-v1: rows done, failed (kind compensation) or undoing / undone / undo_partial (kind undo); null otherwise.'),
});
const actionResponse = z.object({ action: actionView });

export const proposeSchema = z.object({
  summary: z.string().trim().min(1).max(200),
  steps: z.array(z.object({
    method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().min(8).max(2000),
    body: z.string().nullable().optional().describe('The exact JSON text the bridge will send (amounts as strings).'),
    file: z.object({
      sha256: z.string().regex(/^[0-9a-f]{64}$/).describe('SHA-256 of the file bytes'),
      name: z.string().max(255).nullable().optional()
        .describe('The upload\'s file name; required for an upload (400 MCP_BAD_STEP file_name) and bound with the bytes and fields: the upload must carry exactly this name (security review 2 M5).'),
      fields: z.record(z.string().max(100), z.string().max(2000)).refine((f) => Object.keys(f).length <= 20, 'at most 20 fields')
        .nullable().optional()
        .describe('E2/S2: every non-file form field the upload sends (attachableType, attachableId, ...), bound with the file: the request must carry exactly these, or 409 MCP_ACTION_MISMATCH reason body.'),
    }).strict().nullable().optional()
      .describe('A multipart step: the SHA-256 of the file it will upload.'),
  }).strict()).min(1).max(store.MCP_MAX_STEPS),
  before: z.string().max(200_000).nullable().optional().describe('Ignored (S3): the engine reads the record itself and stores that as before. Kept so older clients still validate.'),
}).strict();

const listQuery = z.object({
  tab: z.enum(['waiting', 'attention', 'done', 'rejected', 'all']).optional(),
  status: z.string().max(400).optional()
    .refine((v) => v === undefined || v.split(',').every((s) => (store.MCP_STATUSES as readonly string[]).includes(s.trim())), 'unknown status')
    .describe('mcp-pra3-v1: comma-separated statuses (e.g. failed,interrupted,undo_partial,undoing,applying,accepted); not with tab. '
      + 'total counts every matching row of the company.'),
  page: z.coerce.number().int().min(1).optional(),
  connectionId: z.string().uuid().optional(),
});

// ── Settings ─────────────────────────────────────────────────────────

export const mcpSettingsRouter = Router();
mcpSettingsRouter.use(authenticate);
mcpSettingsRouter.use(companyContext);

mcpSettingsRouter.get('/', ...human, describe({
  summary: 'The company\'s AI connection switches (mcp-store-v1)',
  description: 'Session only. No row yet: enabled false with the Q-328 starting values (Read on, writes off, review on).',
  tags: ['mcp-actions'],
  response: z.object({ settings: settingsView }),
}), async (req, res) => {
  res.json({ settings: await store.loadSettings(db, req.tenantId, req.companyId) });
});

mcpSettingsRouter.put('/', ...admin, validate(settingsInputSchema), describe({
  summary: 'Change the AI connection switches (mcp-store-v1)',
  description: 'Session only, team_management. Fields left out keep their value. Raises generation. '
    + '409 MCP_NOT_AVAILABLE when deleteVoid is turned on before txn-reinstate-v1.',
  tags: ['mcp-actions'],
  body: settingsInputSchema,
  response: z.object({ settings: settingsView }),
}), async (req, res) => {
  res.json({ settings: await store.updateSettings(req.tenantId, req.companyId, req.body as store.SettingsInput, req.userId) });
});

// ── Actions ──────────────────────────────────────────────────────────

export const mcpActionsRouter = Router();
mcpActionsRouter.use(authenticate);
mcpActionsRouter.use(companyContext);
mcpActionsRouter.use(noClient);

mcpActionsRouter.post('/', agentOnly, proposeSize, validate(proposeSchema), describe({
  summary: 'Propose a change (agent; mcp-store-v1)',
  description: 'The engine stores the steps and an engine-built payload, and picks the status: refused (a step class is switched off, '
    + 'refusedReason switched_off; Delete/Void before txn-reinstate-v1, not_available), waiting (a step class has review on) or accepted. '
    + 'Each step must match an allow-listed write route. 400 MCP_BAD_STEP {step, reason}; 413 MCP_PAYLOAD_TOO_LARGE over 256 KB; '
    + '429 MCP_TOO_MANY_WAITING at 200 waiting rows of the connection.',
  tags: ['mcp-actions'],
  body: proposeSchema,
  response: actionResponse,
}), async (req, res) => {
  res.status(201).json({ action: await store.propose(req, req.body as store.ProposeInput) });
});

mcpActionsRouter.get('/', describe({
  summary: 'AI connection Activity (mcp-store-v1)',
  description: 'Session: every row of the company; an agent: its own rows. Tabs (Q-A11c): waiting (waiting, claimed, accepted, applying), '
    + 'attention (failed, interrupted, undo_partial), done (done, undoing, undone), rejected (rejected, refused, superseded). '
    + '200 per page, newest first. Rows touching an account hidden from the viewer have hidden true and no summary or steps. '
    + 'status (mcp-pra3-v1) filters by exact statuses instead of a tab (400 VALIDATION_ERROR for an unknown one or with tab): '
    + 'e.g. the rows a transfer export leaves behind, status=failed,interrupted,undo_partial,undoing,applying,accepted.',
  tags: ['mcp-actions'],
  query: listQuery,
  response: z.object({ actions: z.array(actionView), page: z.number().int(), total: z.number().int() }),
}), async (req, res) => {
  const q = listQuery.parse(req.query);
  if (q.tab !== undefined && q.status !== undefined) throw AppError.badRequest('Send tab or status, not both', 'VALIDATION_ERROR');
  const agent = isAgentPrincipal(req);
  if (agent && req.authKind !== 'api_key') throw AppError.forbidden('Not allowed', 'AGENT_NOT_ALLOWED');
  if (!agent && req.authKind && req.authKind !== 'session') throw AppError.forbidden('This action requires an interactive session (not an API key or download token)', 'SESSION_AUTH_REQUIRED');
  const statuses = q.status === undefined ? undefined : [...new Set(q.status.split(',').map((s) => s.trim() as store.McpStatus))];
  res.json(await store.listActions(req, { tab: q.tab, statuses, page: q.page, connectionId: agent ? undefined : q.connectionId, agent }));
});

mcpActionsRouter.post('/after-restore', ...admin, describe({
  summary: 'After a restore: interrupt in-flight changes; connections confirm again (mcp-store-v1)',
  description: 'Session only, team_management. accepted | applying -> interrupted (a person re-accepts; never automatic); every connection '
    + 'of the company needs Confirm again (POST /mcp-connections/{id}/confirm re-mints its key). Raises generation.',
  tags: ['mcp-actions'],
  response: z.object({ interrupted: z.number().int(), connectionsToConfirm: z.number().int(), generation: z.string() }),
}), async (req, res) => {
  res.json(await store.afterRestore(req));
});

mcpActionsRouter.get('/:id', describe({
  summary: 'One proposed change with its payload (mcp-store-v1)',
  tags: ['mcp-actions'],
  params: idParams,
  response: actionResponse,
}), async (req, res) => {
  const agent = isAgentPrincipal(req);
  if (!agent && req.authKind && req.authKind !== 'session') throw AppError.forbidden('This action requires an interactive session (not an API key or download token)', 'SESSION_AUTH_REQUIRED');
  res.json({ action: await store.getAction(req, idOf(req), agent) });
});

mcpActionsRouter.post('/:id/claim', ...human, describe({
  summary: 'Open a waiting change in a form: waiting -> claimed (mcp-store-v1)',
  description: 'Compare-and-set; again by the same person keeps the claim alive. Released by /release or after 30 minutes idle. '
    + '409 MCP_CLAIMED {claimedBy} (someone else), MCP_ACTION_STATE {status}; 403 SENSITIVE_ACCOUNT, MCP_ACCEPT_PERMISSION.',
  tags: ['mcp-actions'],
  params: idParams,
  response: actionResponse,
}), async (req, res) => {
  res.json({ action: await store.claimAction(req, idOf(req)) });
});

mcpActionsRouter.post('/:id/release', ...human, describe({
  summary: 'Close the form without saving: claimed -> waiting (mcp-store-v1)',
  tags: ['mcp-actions'],
  params: idParams,
  response: actionResponse,
}), async (req, res) => {
  res.json({ action: await store.releaseAction(req, idOf(req)) });
});

const acceptSchema = z.object({ payloadSha256: z.string().regex(/^[0-9a-fA-F]{64}$/) }).strict();
mcpActionsRouter.post('/:id/accept', ...human, validate(acceptSchema), describe({
  summary: 'Accept a change: waiting | interrupted -> accepted (mcp-store-v1)',
  description: 'Needs the payloadSha256 shown (409 MCP_PAYLOAD_CHANGED otherwise). Re-reads the switches FOR SHARE (409 MCP_SETTINGS_CHANGED '
    + '{class, reason}); the person must pass every target route\'s permissions (403 MCP_ACCEPT_PERMISSION) and see every account '
    + 'it names (403 SENSITIVE_ACCOUNT). 409 MCP_CLAIMED while open in a form.',
  tags: ['mcp-actions'],
  params: idParams,
  body: acceptSchema,
  response: actionResponse,
}), async (req, res) => {
  res.json({ action: await store.acceptAction(req, idOf(req), (req.body as z.infer<typeof acceptSchema>).payloadSha256) });
});

const rejectSchema = z.object({ reason: z.string().trim().max(500).nullable().optional() }).strict();
mcpActionsRouter.post('/:id/reject', ...human, validate(rejectSchema), describe({
  summary: 'Reject a change: waiting | interrupted | accepted -> rejected (mcp-store-v1)',
  tags: ['mcp-actions'],
  params: idParams,
  body: rejectSchema,
  response: actionResponse,
}), async (req, res) => {
  res.json({ action: await store.rejectAction(req, idOf(req), (req.body as z.infer<typeof rejectSchema>).reason ?? null) });
});

const stopSchema = z.object({ reason: z.string().trim().max(500).nullable().optional() }).strict();
mcpActionsRouter.post('/:id/stop', ...human, validate(stopSchema), describe({
  summary: 'Stop a change stuck in applying: applying -> failed (steps committed) | rejected (none) (A11 review)',
  description: 'For a change whose applier is gone (MCP turned off mid-apply, the app closed). With committed steps the row is '
    + 'failed (Needs attention) with {compensated, notReversed}, and POST /undo/start then reverses them; with none it is rejected. '
    + 'A step the applier still sends afterwards is refused (409 MCP_ACTION_MISMATCH state). 409 MCP_ACTION_STATE when not applying.',
  tags: ['mcp-actions'],
  params: idParams,
  body: stopSchema,
  response: actionResponse.extend({ compensated: z.array(z.number().int()), notReversed: z.array(z.number().int()) }),
}), async (req, res) => {
  res.json(await store.stopAction(req, idOf(req), (req.body as z.infer<typeof stopSchema>).reason ?? null));
});

mcpActionsRouter.post('/:id/apply', agentOnly, describe({
  summary: 'Start applying an accepted change: accepted -> applying (agent; mcp-store-v1)',
  description: 'Re-reads the switches FOR SHARE (409 MCP_SETTINGS_CHANGED). Then send each step with X-CL-Action (mcp-step-ledger-v1).',
  tags: ['mcp-actions'],
  params: idParams,
  response: actionResponse,
}), async (req, res) => {
  res.json({ action: await store.applyAction(req, idOf(req)) });
});

const failSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
mcpActionsRouter.post('/:id/fail', agentOnly, validate(failSchema), describe({
  summary: 'Report that applying failed (agent; mcp-store-v1, mcp-undo-v1)',
  description: 'applying -> waiting with the reason when no step committed (Q-A11e), else failed. Before failing, the agent reverses its '
    + 'own committed steps (compensation, mcp-undo-v1: the reversal route with X-CL-Action and Idempotency-Key <id hex>_c<step>_<n>). '
    + 'compensated: steps whose every entity was reversed; notReversed: the other committed steps (a person undoes them).',
  tags: ['mcp-actions'],
  params: idParams,
  body: failSchema,
  response: z.object({ action: actionView, compensated: z.array(z.number().int()), notReversed: z.array(z.number().int()) }),
}), async (req, res) => {
  res.json(await store.failAction(req, idOf(req), (req.body as z.infer<typeof failSchema>).reason));
});

const interruptSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
mcpActionsRouter.post('/:id/interrupt', agentOnly, validate(interruptSchema), describe({
  summary: 'Stop applying with an unknown outcome: applying -> interrupted (agent; mcp-undo-v1)',
  description: 'For a step whose outcome the agent does not know (an email that may have been sent); never resent automatically. '
    + 'A person re-accepts (applying continues at nextStep) or rejects, as after a restore. 409 MCP_ACTION_STATE {status}.',
  tags: ['mcp-actions'],
  params: idParams,
  body: interruptSchema,
  response: actionResponse,
}), async (req, res) => {
  res.json({ action: await store.interruptAction(req, idOf(req), (req.body as z.infer<typeof interruptSchema>).reason) });
});

mcpActionsRouter.post('/:id/undo/start', ...human, describe({
  summary: 'Start undoing a done change: done | undo_partial -> undoing (session; mcp-undo-v1)',
  description: 'Returns the row with stepsDone (entity ids) and undo {state, entities:[{step, entityId, reversed, kind}], cannotUndo:[{step, code}]}. '
    + 'Then send each reversal in this session with X-CL-Action: <id> (each route keeps its own permission and closing-date checks); '
    + 'finish with /undo/finish. A change with a reconciliation: only an Admin (403 RECONCILE_ADMIN_REQUIRED) and only the newest '
    + 'reconciliation of its account (409 RECONCILIATION_NOT_LATEST). 403 SENSITIVE_ACCOUNT, MCP_ACCEPT_PERMISSION; 409 MCP_ACTION_STATE; '
    + '409 MCP_UNDO_NOTHING (nothing left to reverse); 409 MCP_UNDO_NO_ENTITY {steps} when only done steps that recorded no entity are left (mcp-pra3-v1).',
  tags: ['mcp-actions'],
  params: idParams,
  response: actionResponse,
}), async (req, res) => {
  const { undoStart } = await import('../services/mcp-undo.js');
  res.json(await undoStart(req, idOf(req)));
});

mcpActionsRouter.post('/:id/undo/finish', ...human, describe({
  summary: 'Finish undoing: undoing -> undone | undo_partial (session; mcp-undo-v1)',
  description: 'undone when every entity that can be undone was reversed (cannotUndo steps, a sent email MCP_UNDO_EMAIL or a step with no '
    + 'reversal route MCP_UNDO_NO_ROUTE, are left out and listed), else undo_partial: /undo/start again continues from the progress.',
  tags: ['mcp-actions'],
  params: idParams,
  response: actionResponse,
}), async (req, res) => {
  const { undoFinish } = await import('../services/mcp-undo.js');
  res.json(await undoFinish(req, idOf(req)));
});
