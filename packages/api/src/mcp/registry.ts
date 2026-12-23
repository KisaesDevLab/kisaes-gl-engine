// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// The MCP tool registry. A tool is its input schema (Zod: validated on every
// call and published to clients as JSON Schema), the token scope it needs,
// and the permission the caller must hold in the client's books. The
// dispatcher in server.ts enforces all three before a handler runs, so a
// handler never checks access itself and a new tool cannot forget to.

import type { McpSession } from './context.js';
import { z, type ZodRawShape, type ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { getResourceDef } from '@kis-books/shared';
import type {
  EffectivePermissions, McpAuthContext, McpScope, PermissionAction, PracticeFeatureFlagKey, ResourceKey,
} from '@kis-books/shared';
import type { McpSimpleModeDoor } from '../services/simple-mode/mcp.js';

/** A failure the caller can act on. `code` is stable; clients and tests match on it. */
export class McpToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}

/** The client's books a company tool runs in, already checked for access. */
export interface McpClientContext {
  companyId: string;
  companyName: string;
  tenantId: string;
  /**
   * The company to filter a read by. Set when the client file holds more
   * than one company; otherwise undefined, because the whole file is then
   * this company, rows that carry no company stamp included (the report
   * builders match a company exactly and would leave those rows out).
   */
  readCompanyId: string | undefined;
  /** The caller's role in this client's tenant. */
  role: string;
  isSuperAdmin: boolean;
  /** 'client' is a portal (external) user, who never reaches Practice. */
  userType: 'staff' | 'client';
  permissions: EffectivePermissions;
}

export interface ToolContext extends McpClientContext {
  auth: McpAuthContext;
  userId: string;
}

export interface SessionContext {
  auth: McpAuthContext;
  /** The connection, which keys its remembered client (see context.ts). */
  session: McpSession;
  /** Where the call came from, for tools that write their own log rows (across-clients.ts). */
  request?: { ipAddress?: string; userAgent?: string };
}

/**
 * What a Practice tool demands besides scope and permission; guards.ts
 * enforces it. Declaring guards at all means: practice access (no portal
 * user, no read-only role) and the company's AI consent.
 */
export interface ToolGuards {
  /** Feature flags of the mirrored route; all must be on. [] when the route checks none. */
  flags: readonly PracticeFeatureFlagKey[];
  /** The route's role check. `superAdmin`: whether a super admin passes without the role. */
  roles?: { allow: readonly string[]; superAdmin: boolean };
  /** Any other rule of the route; throws McpToolError or AppError to refuse. */
  check?: (client: McpClientContext, userId: string) => Promise<void>;
}

/** A daily limit per person, counted in the database (daily-cap.ts). */
export interface DailyCap {
  /** Keys the count; at most 40 characters. */
  purpose: string;
  limit: number;
  /** Counted per company, or once for the person across everything. */
  perCompany: boolean;
  /** Completes "You have reached today's limit of N ..." */
  what: string;
}

/** Messages to clients (owner decision 2026-12-23). */
export const CLIENT_SENDS: DailyCap = { purpose: 'client_send', limit: 25, perCompany: true, what: 'messages to clients of this company through MCP' };
/** New client files (owner decision 2026-12-23), for the later create_client tool. */
export const NEW_CLIENTS: DailyCap = { purpose: 'new_client', limit: 10, perCompany: false, what: 'new clients through MCP' };

/** What a two-step tool shows before it runs. */
export interface ToolPreview {
  /** Returned to the caller. Leave out values that change by themselves (the time, a view counter). */
  show: unknown;
  /** More data that must not change between preview and confirmation, not shown (a row's updated_at). */
  state?: unknown;
}

/** Preview, then the same call with a one-time code (confirm.ts). */
export interface TwoStep<Ctx> {
  /** Reads only. Runs at the preview and again at the confirmation. */
  preview: (params: Record<string, unknown>, ctx: Ctx) => Promise<ToolPreview>;
  cap?: DailyCap;
  /** The one contact a sending tool reaches. */
  recipient?: (params: Record<string, unknown>, ctx: Ctx) => Promise<string>;
}

/** The argument that carries the code. audit.ts redacts it because the name holds "token". */
export const CONFIRM_ARG = 'confirm_token';

/** The permission a tool needs in the client's books; every listed resource is required. */
export interface ToolAccess {
  resources: readonly ResourceKey[];
  action: PermissionAction;
  /** View access is enough although the tool writes; see PracticeSpec. */
  viewIsEnough?: true;
}

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

interface ToolBase {
  name: string;
  description: string;
  input: z.ZodObject<ZodRawShape>;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  /** Refused for API keys: only a person's own sign-in through a connected app (OAuth) may call it. */
  signedInOnly?: boolean;
}

export interface CompanyTool extends ToolBase {
  kind: 'company';
  scope: McpScope;
  access: ToolAccess;
  /** Practice tools only. */
  guards?: ToolGuards;
  twoStep?: TwoStep<ToolContext>;
  /** Refuses dates in a signed-off month before its handler runs (`touches`). */
  checksSignOff?: true;
  /** Simple Mode entry of a Practice write tool; the older tools have theirs in simple-mode/mcp.ts. */
  simpleMode?: McpSimpleModeDoor | null;
  handler: (params: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

/** Tools about the connection itself (which client is active). No company, no scope. */
export interface SessionTool extends ToolBase {
  kind: 'session';
  handler: (params: Record<string, unknown>, ctx: SessionContext) => Promise<unknown>;
}

/** Tools that act across the caller's own bank connections rather than in one client. */
export interface UserTool extends ToolBase {
  kind: 'user';
  scope: McpScope;
  twoStep?: TwoStep<SessionContext>;
  handler: (params: Record<string, unknown>, ctx: SessionContext) => Promise<unknown>;
}

export type ToolDef = CompanyTool | SessionTool | UserTool;

const tools = new Map<string, ToolDef>();

export function getTool(name: string): ToolDef | undefined {
  return tools.get(name);
}

export function listTools(): ToolDef[] {
  return Array.from(tools.values());
}

// ─── Input helpers ──────────────────────────────────────────────
//
// Some MCP clients send every argument as a string. These accept that form
// and the typed one, and publish the typed one.

const emptyToUndefined = (v: unknown) => (v === '' || v === null ? undefined : v);

export const id = (what: string) => z.string().uuid().describe(what);
/** Optional id; an empty string counts as absent. */
export const optId = (what: string) => z.preprocess(emptyToUndefined, z.string().uuid().optional()).describe(what);
export const date = (what: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').describe(`${what} (YYYY-MM-DD)`);
export const optDate = (what: string) =>
  z.preprocess(emptyToUndefined, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional()).describe(`${what} (YYYY-MM-DD)`);
/** A decimal amount as a string, e.g. "125.00". A JSON number is accepted and converted. */
export const money = (what: string) =>
  z.preprocess((v) => (typeof v === 'number' ? String(v) : v), z.string().regex(/^-?\d+(\.\d{1,4})?$/, 'Use a decimal string such as "125.00"'))
    .describe(`${what} (decimal string, e.g. "125.00")`);
export const text = (what: string) => z.string().describe(what);
export const optText = (what: string) => z.preprocess((v) => (v === null ? undefined : v), z.string().optional()).describe(what);
export const optInt = (what: string, max: number) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : emptyToUndefined(v)), z.number().int().min(1).max(max).optional())
    .describe(what);
export const optBool = (what: string) =>
  z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : emptyToUndefined(v)), z.boolean().optional()).describe(what);
/** An array argument; a JSON-encoded string of the array is accepted too. */
export function jsonArray<T extends ZodTypeAny>(inner: z.ZodArray<T> | z.ZodEffects<z.ZodArray<T>>, what: string) {
  return z.preprocess((v) => {
    if (typeof v !== 'string') return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }, inner).describe(what);
}

const COMPANY_ID = optId(
  'The client company to act on (an id from list_companies). Omit to use the company set with set_active_company; a call that changes data should always pass it.',
);

function toInputSchema(schema: z.ZodObject<ZodRawShape>): Record<string, unknown> {
  const json = zodToJsonSchema(schema, { $refStrategy: 'none', target: 'jsonSchema7' }) as Record<string, unknown>;
  delete json['$schema'];
  return json;
}

function add(def: ToolDef): void {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(def.name)) throw new Error(`MCP tool name not allowed: ${def.name}`);
  if (tools.has(def.name)) throw new Error(`MCP tool registered twice: ${def.name}`);
  tools.set(def.name, def);
}

interface CompanyToolSpec<S extends ZodRawShape> {
  title: string;
  description: string;
  input: S;
  scope: McpScope;
  /** Permission resource(s) in the client's books, as the REST routers gate them. */
  resource: ResourceKey | readonly ResourceKey[];
  /** 'read' needs view access; 'write' needs full access. */
  mode: 'read' | 'write';
  /** A write that removes or reverses something (void, undo, discard). */
  destructive?: boolean;
  idempotent?: boolean;
  /** Reaches outside the books (sends email, calls the bank). */
  openWorld?: boolean;
  /**
   * The dates this write touches. It is refused when one is in a month whose
   * close has both sign-offs or a year whose trial balance is Complete
   * (close-month.ts). Practice tools check in their own handlers instead.
   */
  touches?: (params: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<string[]> | string[];
  handler: (params: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<unknown>;
}

export function companyTool<S extends ZodRawShape>(name: string, spec: CompanyToolSpec<S>): void {
  const input = z.object({ company_id: COMPANY_ID, ...spec.input }) as unknown as z.ZodObject<ZodRawShape>;
  const { touches } = spec;
  const readOnly = spec.mode === 'read';
  add({
    kind: 'company',
    name,
    description: spec.description,
    input,
    inputSchema: toInputSchema(input),
    annotations: {
      title: spec.title,
      readOnlyHint: readOnly,
      ...(readOnly ? {} : { destructiveHint: !!spec.destructive, idempotentHint: !!spec.idempotent }),
      openWorldHint: !!spec.openWorld,
    },
    scope: spec.scope,
    access: {
      resources: typeof spec.resource === 'string' ? [spec.resource] : spec.resource,
      action: readOnly ? 'read' : 'update',
    },
    ...(touches ? { checksSignOff: true as const } : {}),
    handler: (touches ? async (params: Parameters<typeof touches>[0], ctx: ToolContext) => {
      const { assertNotSignedOff } = await import('./close-month.js');
      await assertNotSignedOff(ctx, await touches(params, ctx));
      return spec.handler(params, ctx);
    } : spec.handler) as CompanyTool['handler'],
  });
}

interface SessionToolSpec<S extends ZodRawShape> {
  title: string;
  description: string;
  input: S;
  readOnly: boolean;
  handler: (params: z.infer<z.ZodObject<S>>, ctx: SessionContext) => Promise<unknown>;
}

export function sessionTool<S extends ZodRawShape>(name: string, spec: SessionToolSpec<S>): void {
  const input = z.object(spec.input) as unknown as z.ZodObject<ZodRawShape>;
  add({
    kind: 'session',
    name,
    description: spec.description,
    input,
    inputSchema: toInputSchema(input),
    annotations: {
      title: spec.title,
      readOnlyHint: spec.readOnly,
      ...(spec.readOnly ? {} : { destructiveHint: false, idempotentHint: true }),
      openWorldHint: false,
    },
    handler: spec.handler as SessionTool['handler'],
  });
}

interface UserToolSpec<S extends ZodRawShape> extends SessionToolSpec<S> {
  scope: McpScope;
  openWorld?: boolean;
}

export function userTool<S extends ZodRawShape>(name: string, spec: UserToolSpec<S>): void {
  const input = z.object(spec.input) as unknown as z.ZodObject<ZodRawShape>;
  add({
    kind: 'user',
    name,
    description: spec.description,
    input,
    inputSchema: toInputSchema(input),
    annotations: {
      title: spec.title,
      readOnlyHint: spec.readOnly,
      ...(spec.readOnly ? {} : { destructiveHint: false, idempotentHint: true }),
      openWorldHint: !!spec.openWorld,
    },
    scope: spec.scope,
    handler: spec.handler as UserTool['handler'],
  });
}

// ─── Practice tools ─────────────────────────────────────────────
//
// One helper per kind of tool. The scope follows from what the tool does:
// reading is practice_read, anything else is practice.

type Params<S extends ZodRawShape> = z.infer<z.ZodObject<S>>;

interface PracticeSpec<S extends ZodRawShape>
  extends Omit<CompanyToolSpec<S>, 'scope' | 'mode'>, ToolGuards {
  signedInOnly?: boolean;
  /**
   * For a change whose route asks only view access because the resource has
   * no full level (`writable: false`, such as reports: nobody, not even an
   * owner, holds more than view). Refused at registration for any other
   * resource. The tool is still a write in every other check.
   */
  viewIsEnough?: true;
}

type PracticeToolSpec<S extends ZodRawShape> = PracticeSpec<S> & (
  | { mode: 'read'; simpleMode?: undefined }
  /** `simpleMode`: what Simple Mode hides that this tool makes or edits; null for nothing. */
  | { mode: 'write'; simpleMode: McpSimpleModeDoor | null }
);

interface PracticeTwoStepSpec<S extends ZodRawShape> extends PracticeSpec<S> {
  simpleMode: McpSimpleModeDoor | null;
  preview: (params: Params<S>, ctx: ToolContext) => Promise<ToolPreview>;
}

const guardsOf = (spec: ToolGuards): ToolGuards => ({ flags: spec.flags, roles: spec.roles, check: spec.check });

const CONFIRM_INPUT = optText(`Leave out on the first call. The one-time code from this tool's own preview, sent back with the same arguments after the user has agreed.`);
const TWO_STEP_NOTE = ` Two steps: call it without ${CONFIRM_ARG} first, which changes nothing and returns a preview and a code; `
  + `show the user the preview and, only if they agree, call it again with the same arguments and ${CONFIRM_ARG}. A code works once, for 10 minutes.`;

function withConfirmInput<S extends ZodRawShape>(name: string, input: S): S {
  if (CONFIRM_ARG in input) throw new Error(`MCP tool ${name}: ${CONFIRM_ARG} is added by the two-step helper`);
  return { ...input, [CONFIRM_ARG]: CONFIRM_INPUT };
}

/** A Practice tool that reads, or makes a change that is easy to undo and reaches nobody. */
export function practiceTool<S extends ZodRawShape>(name: string, spec: PracticeToolSpec<S>): void {
  if (spec.viewIsEnough) {
    const resources = typeof spec.resource === 'string' ? [spec.resource] : spec.resource;
    if (resources.length === 0 || resources.some((r) => getResourceDef(r)?.writable !== false)) {
      throw new Error(`MCP tool ${name}: viewIsEnough is only for resources that have no full access level`);
    }
  }
  companyTool(name, { ...spec, scope: spec.mode === 'read' ? 'practice_read' : 'practice' });
  if (spec.viewIsEnough) (tools.get(name) as CompanyTool).access.viewIsEnough = true;
  Object.assign(tools.get(name) as CompanyTool, {
    guards: guardsOf(spec), simpleMode: spec.simpleMode, signedInOnly: spec.signedInOnly,
  });
}

function addTwoStepTool<S extends ZodRawShape>(name: string, spec: PracticeTwoStepSpec<S>, extra: Partial<TwoStep<ToolContext>>): void {
  practiceTool(name, {
    ...spec, mode: 'write', input: withConfirmInput(name, spec.input), description: spec.description + TWO_STEP_NOTE,
  });
  (tools.get(name) as CompanyTool).twoStep = { preview: spec.preview as TwoStep<ToolContext>['preview'], ...extra };
}

/** A Practice tool that posts to the ledger, or makes any other change to show first. */
export function practiceTwoStepTool<S extends ZodRawShape>(name: string, spec: PracticeTwoStepSpec<S>): void {
  addTwoStepTool(name, spec, {});
}

/**
 * A Practice tool that contacts a client: two steps, one contact per
 * confirmed call, 25 a day per person and company. `recipient` returns the
 * contact's id, checked to belong to ctx's tenant and company.
 */
export function practiceSendingTool<S extends ZodRawShape>(
  name: string, spec: PracticeTwoStepSpec<S> & { recipient: (params: Params<S>, ctx: ToolContext) => Promise<string> },
): void {
  addTwoStepTool(name, {
    ...spec, openWorld: true,
    description: `${spec.description} One contact per call, at most ${CLIENT_SENDS.limit} a day per person and company.`,
  }, { cap: CLIENT_SENDS, recipient: spec.recipient as TwoStep<ToolContext>['recipient'] });
}

/**
 * A two-step tool that runs in no client (create_client, later). No client
 * means no permission, Practice guard or AI consent check here: the preview
 * must refuse whoever may not do it, and it runs again at the confirmation.
 * Every user tool is listed in scope-enforcement.test.ts (USER_TOOLS).
 */
export function userTwoStepTool<S extends ZodRawShape>(
  name: string, spec: Omit<UserToolSpec<S>, 'readOnly'> & {
    signedInOnly?: boolean; cap?: DailyCap;
    preview: (params: Params<S>, ctx: SessionContext) => Promise<ToolPreview>;
  },
): void {
  if (spec.cap?.perCompany) throw new Error(`MCP tool ${name}: a per-company cap needs a client`);
  userTool(name, { ...spec, readOnly: false, input: withConfirmInput(name, spec.input), description: spec.description + TWO_STEP_NOTE });
  const tool = tools.get(name) as UserTool;
  tool.signedInOnly = spec.signedInOnly;
  tool.annotations.idempotentHint = false;
  tool.twoStep = { preview: spec.preview as TwoStep<SessionContext>['preview'], cap: spec.cap };
}
