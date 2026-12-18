// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { eq, and, isNull, ne, or, asc, desc, inArray, sql } from 'drizzle-orm';
import { db, type DbOrTx, type Tx } from '../db/index.js';
import { invoiceTemplates, transactions, customFields } from '../db/schema/index.js';
import { DEFAULT_LAYOUT_COLUMNS, type InvoiceLayoutColumns } from '../db/schema/templates.js';
import {
  checkFormDesign, formDesignSchema, formDesignCustomFieldIds, FORM_LAYOUT_TYPES,
  type FormDesign, type FormDesignFieldDef, type FormLayoutType,
} from '@kis-books/shared';
import { AppError } from '../utils/errors.js';
import { auditLog } from '../middleware/audit.js';
import * as ledger from './ledger.service.js';

type TemplateRow = typeof invoiceTemplates.$inferSelect;

/** The name of a company's first layout (U-130). */
export const STANDARD_LAYOUT_NAME = 'Standard';

export async function list(tenantId: string) {
  return db.select().from(invoiceTemplates).where(eq(invoiceTemplates.tenantId, tenantId));
}

/** The layout form type of a transaction type (U-340); null for types without one. */
export function formTypeOfTxn(txnType: string | null | undefined): FormLayoutType | null {
  switch (txnType) {
    case 'invoice': return 'invoice';
    case 'cash_sale': return 'sales_receipt';
    case 'credit_memo': return 'credit_memo';
    default: return null;
  }
}

export function isFormLayoutType(x: unknown): x is FormLayoutType {
  return typeof x === 'string' && (FORM_LAYOUT_TYPES as readonly string[]).includes(x);
}

/**
 * The default template. With a company (U-111): that company's default
 * template, else the legacy tenant-wide one (company_id NULL), else null.
 * Without one: the tenant's first default, as before.
 */
export async function getDefault(tenantId: string, companyId?: string, formType: FormLayoutType = 'invoice'): Promise<TemplateRow | null> {
  if (companyId) {
    const own = await db.query.invoiceTemplates.findFirst({
      where: and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.companyId, companyId),
        eq(invoiceTemplates.formType, formType), eq(invoiceTemplates.isDefault, true)),
    });
    if (own) return own;
    // U-340: a form type without its own default prints with the invoice
    // default, as every form did before form-layouts-v2.
    if (formType !== 'invoice') return getDefault(tenantId, companyId, 'invoice');
    const legacy = await db.query.invoiceTemplates.findFirst({
      where: and(eq(invoiceTemplates.tenantId, tenantId), isNull(invoiceTemplates.companyId),
        eq(invoiceTemplates.formType, 'invoice'), eq(invoiceTemplates.isDefault, true)),
    });
    return legacy || null;
  }
  const template = await db.query.invoiceTemplates.findFirst({
    where: and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.formType, 'invoice'), eq(invoiceTemplates.isDefault, true)),
  });
  return template || null;
}

/** Form types with their own footer override (U-111). */
export const FOOTER_TYPES = ['invoice', 'cash_sale', 'credit_memo', 'statement'] as const;
export type FooterType = (typeof FOOTER_TYPES)[number];
export const DEFAULT_FOOTER = 'Thank you for your business!';

/** The footer a form of `type` prints: its non-blank override, else the template footer, else the default. */
export function resolveFooter(
  template: { footerText?: string | null; footerOverrides?: Record<string, string | null> | null } | null,
  type: FooterType,
): string {
  const override = template?.footerOverrides?.[type];
  if (typeof override === 'string' && override.trim() !== '') return override;
  return template?.footerText || DEFAULT_FOOTER;
}

export function resolvedFooters(
  template: { footerText?: string | null; footerOverrides?: Record<string, string | null> | null } | null,
): Record<FooterType, string> {
  return Object.fromEntries(FOOTER_TYPES.map((t) => [t, resolveFooter(template, t)])) as Record<FooterType, string>;
}

/** Other defaults of the same company (or of the legacy tenant-wide rows) — not of other companies (U-130). */
function sameScopeDefaults(tenantId: string, companyId: string | null | undefined, formType: FormLayoutType = 'invoice') {
  return and(
    eq(invoiceTemplates.tenantId, tenantId),
    companyId ? eq(invoiceTemplates.companyId, companyId) : isNull(invoiceTemplates.companyId),
    eq(invoiceTemplates.formType, formType),
    eq(invoiceTemplates.isDefault, true),
  );
}

export async function create(tenantId: string, input: {
  name: string; logoUrl?: string; accentColor?: string;
  showShipTo?: boolean; showPoNumber?: boolean; showTerms?: boolean;
  footerText?: string; isDefault?: boolean;
}, userId?: string) {
  // If setting as default, unset the other defaults of its scope (tenant-wide rows).
  if (input.isDefault) {
    await db.update(invoiceTemplates)
      .set({ isDefault: false })
      .where(sameScopeDefaults(tenantId, null));
  }

  const [template] = await db.insert(invoiceTemplates).values({
    tenantId,
    ...input,
  }).returning();

  if (template) {
    await auditLog(tenantId, 'create', 'invoice_template', template.id, null, template, userId);
  }
  return template;
}

export async function update(tenantId: string, id: string, input: {
  name?: string; logoUrl?: string | null; accentColor?: string;
  showShipTo?: boolean; showPoNumber?: boolean; showTerms?: boolean;
  footerText?: string | null; isDefault?: boolean;
  footerOverrides?: Record<string, string | null>;
}, userId?: string) {
  const before = await db.query.invoiceTemplates.findFirst({
    where: and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, id)),
  });

  if (input.isDefault && before) {
    await db.update(invoiceTemplates)
      .set({ isDefault: false })
      .where(and(sameScopeDefaults(tenantId, before.companyId, before.formType), ne(invoiceTemplates.id, id)));
  }

  // U-340: a designed layout keeps its design in step with these options.
  const design = before?.design ? legacyIntoDesign(before.design, input) : undefined;
  const [updated] = await db.update(invoiceTemplates)
    .set({ ...input, ...(design ? { design } : {}), updatedAt: new Date() })
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, id)))
    .returning();

  if (!updated) throw AppError.notFound('Invoice template not found');
  await auditLog(tenantId, 'update', 'invoice_template', updated.id, before ?? null, updated, userId);
  return updated;
}

export async function remove(tenantId: string, id: string, userId?: string) {
  const before = await db.query.invoiceTemplates.findFirst({
    where: and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, id)),
  });
  await db.delete(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, id)));
  if (before) {
    await auditLog(tenantId, 'delete', 'invoice_template', id, before, null, userId);
  }
}

/**
 * The company's own default template (U-111), created on first write as a
 * copy of the template it read until then (the legacy tenant-wide one, or
 * the built-in defaults). Other companies keep reading theirs.
 */
export async function getOrCreateCompanyDefault(tenantId: string, companyId: string, userId?: string, formType: FormLayoutType = 'invoice') {
  const own = await db.query.invoiceTemplates.findFirst({
    where: and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.companyId, companyId),
      eq(invoiceTemplates.formType, formType), eq(invoiceTemplates.isDefault, true)),
  });
  if (own) return own;
  return db.transaction(async (tx) => {
    await lockCompanyLayouts(tx, tenantId, companyId);
    return ensureCompanyDefault(tx, tenantId, companyId, userId, formType);
  });
}

/** Serializes layout writes of one company (names, the default, deletes). */
async function lockCompanyLayouts(tx: Tx, tenantId: string, companyId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`invoice-layouts:${tenantId}:${companyId}`}, 0))`);
}

/**
 * The company's default layout, under the company lock. A company with
 * layouts but none default (not reachable through the API) has its newest
 * made default; a company with none gets a copy of the template it read
 * until then (the legacy tenant-wide one, or the built-in defaults), named
 * 'Standard' when that one was the seeded 'Default'.
 */
async function ensureCompanyDefault(
  tx: Tx, tenantId: string, companyId: string, userId?: string, formType: FormLayoutType = 'invoice',
): Promise<TemplateRow> {
  const rows = await tx.select().from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.companyId, companyId), eq(invoiceTemplates.formType, formType)))
    .orderBy(desc(invoiceTemplates.updatedAt), asc(invoiceTemplates.id));
  const current = rows.find((r) => r.isDefault);
  if (current) return current;
  const promotable = rows.find((r) => !r.isArchived) ?? rows[0];
  if (promotable) {
    const [promoted] = await tx.update(invoiceTemplates).set({ isDefault: true, isArchived: false, updatedAt: new Date() })
      .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, promotable.id))).returning();
    await auditLog(tenantId, 'update', 'invoice_template', promotable.id, promotable, promoted, userId, tx);
    return promoted!;
  }
  if (formType !== 'invoice') {
    // U-340: a form type's first layout copies the invoice default (what it
    // printed with until now), with the standard design of its own form.
    const invoiceDefault = await ensureCompanyDefault(tx, tenantId, companyId, userId, 'invoice');
    const [created] = await tx.insert(invoiceTemplates).values({
      tenantId,
      companyId,
      formType,
      name: STANDARD_LAYOUT_NAME,
      logoUrl: invoiceDefault.logoUrl,
      accentColor: invoiceDefault.accentColor,
      showShipTo: invoiceDefault.showShipTo,
      showPoNumber: invoiceDefault.showPoNumber,
      showTerms: invoiceDefault.showTerms,
      footerText: invoiceDefault.footerText,
      footerOverrides: invoiceDefault.footerOverrides ?? {},
      lineColumns: layoutColumns(invoiceDefault),
      design: null,
      isDefault: true,
    }).returning();
    if (!created) throw AppError.internal('Failed to create the company form layout');
    await auditLog(tenantId, 'create', 'invoice_template', created.id, null, created, userId, tx);
    return created;
  }
  const [legacy] = await tx.select().from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), isNull(invoiceTemplates.companyId), eq(invoiceTemplates.formType, 'invoice')))
    .orderBy(desc(invoiceTemplates.isDefault), asc(invoiceTemplates.createdAt), asc(invoiceTemplates.id))
    .limit(1);
  const [created] = await tx.insert(invoiceTemplates).values({
    tenantId,
    companyId,
    name: !legacy || legacy.name === 'Default' ? STANDARD_LAYOUT_NAME : legacy.name,
    logoUrl: legacy?.logoUrl ?? null,
    accentColor: legacy?.accentColor ?? '#2563EB',
    showShipTo: legacy?.showShipTo ?? false,
    showPoNumber: legacy?.showPoNumber ?? false,
    showTerms: legacy?.showTerms ?? true,
    footerText: legacy?.footerText ?? DEFAULT_FOOTER,
    footerOverrides: legacy?.footerOverrides ?? {},
    lineColumns: legacy?.lineColumns ?? DEFAULT_LAYOUT_COLUMNS,
    isDefault: true,
  }).returning();
  if (!created) throw AppError.internal('Failed to create the company invoice template');
  await auditLog(tenantId, 'create', 'invoice_template', created.id, null, created, userId, tx);
  return created;
}

export async function seedDefault(tenantId: string) {
  const existing = await list(tenantId);
  if (existing.length > 0) return;

  await create(tenantId, {
    name: STANDARD_LAYOUT_NAME,
    accentColor: '#2563EB',
    showTerms: true,
    footerText: 'Thank you for your business!',
    isDefault: true,
  });
}

// ─── Invoice layouts (U-130, invoice-layouts-v1) ────────────────────
//
// Each invoice_templates row of a company is one of its invoice print
// layouts; exactly one is the default (uq_invoice_templates_company_default).
// GET/PUT /company/invoice-template keep reading and writing the default.
// Every write takes the company lock, so names, the default and archiving
// don't race. Layouts are archived, never deleted (owner 2026-10-31). Invoices name theirs in transactions.invoice_layout_id
// (NULL = the company default).

export interface InvoiceLayoutInput {
  name?: string;
  accentColor?: string;
  logoUrl?: string | null;
  showShipTo?: boolean;
  showPoNumber?: boolean;
  showTerms?: boolean;
  footerText?: string | null;
  footerOverrides?: Record<string, string | null | undefined>;
  columns?: Partial<InvoiceLayoutColumns>;
  /** Update only: archive (true) or unarchive (false); the default can't be archived. */
  isArchived?: boolean;
  /** U-340: the form design (null = the standard form). */
  design?: FormDesign | null;
  /** U-340, create only: the kind of form (default invoice). */
  formType?: FormLayoutType;
}

// ─── Designs (U-340, form-layouts-v2) ───────────────────────────────
//
// A design is kept in step with the U-130 options, both ways, so clients
// that know only lineColumns / showShipTo / showPoNumber / showTerms /
// accentColor read what prints, and their writes change the design too.

type LegacyOptions = {
  lineColumns?: InvoiceLayoutColumns;
  showShipTo?: boolean;
  showPoNumber?: boolean;
  showTerms?: boolean;
  accentColor?: string;
};

const LEGACY_COLUMN_KEYS = ['item', 'description', 'serviceDate', 'quantity', 'rate'] as const;

function trimOrNull(s: string | null | undefined): string | null {
  const t = (s ?? '').trim();
  return t === '' ? null : t;
}

/** Trims the title and labels (blank = standard), lower-cases custom field ids. */
export function normalizeDesign(design: FormDesign): FormDesign {
  return {
    ...design,
    title: trimOrNull(design.title),
    ...(design.headerFields ? {
      headerFields: design.headerFields.map((h) => ({
        ...h, ...(h.customFieldId ? { customFieldId: h.customFieldId.toLowerCase() } : {}), label: trimOrNull(h.label),
      })),
    } : {}),
    ...(design.columns ? {
      columns: design.columns.map((c) => ({
        ...c, ...(c.customFieldId ? { customFieldId: c.customFieldId.toLowerCase() } : {}), label: trimOrNull(c.label),
      })),
    } : {}),
    ...(design.accentColor ? { accentColor: design.accentColor.toUpperCase() } : {}),
  };
}

/** A custom field as a design uses it (custom-fields-v1): its definition plus name and kind for printing. */
export type DesignField = FormDesignFieldDef & { id: string; name: string; kind: string };

/**
 * The company's custom fields a design names, by lower-case id. A field of
 * another company is left out (as custom-fields.service scopes them: the
 * company's own, or tenant-wide ones with no company).
 */
export async function designFields(
  executor: DbOrTx, tenantId: string, companyId: string | null | undefined, design: FormDesign | null | undefined,
): Promise<Map<string, DesignField>> {
  const ids = [...new Set(formDesignCustomFieldIds(design))];
  const out = new Map<string, DesignField>();
  if (ids.length === 0) return out;
  const rows = await executor.select().from(customFields).where(and(
    eq(customFields.tenantId, tenantId),
    inArray(customFields.id, ids),
    companyId ? or(eq(customFields.companyId, companyId), isNull(customFields.companyId)) : isNull(customFields.companyId),
  ));
  for (const r of rows) {
    out.set(r.id.toLowerCase(), {
      id: r.id, name: r.name, kind: r.kind, appliesTo: r.appliesTo, lineForms: r.lineForms ?? null, isArchived: r.isArchived,
    });
  }
  return out;
}

/**
 * Throws 400 FORM_DESIGN_INVALID {problems: [{path, code, message}]} when the
 * design can't be saved for the form type (shared checkFormDesign). Custom
 * fields are checked against the company's custom_fields: each must exist
 * (CUSTOM_FIELD_UNKNOWN; an id the stored design already had is kept, as its
 * field may have been deleted since) and be the right kind for its place
 * (CUSTOM_FIELD_WRONG_SCOPE). Only active ones count toward the limits.
 */
export async function assertDesign(
  executor: DbOrTx, tenantId: string, companyId: string, formType: FormLayoutType,
  design: FormDesign | null | undefined, stored?: FormDesign | null,
): Promise<FormDesign | null | undefined> {
  if (design === undefined || design === null) return design;
  const parsed = formDesignSchema.safeParse(design);
  if (!parsed.success) {
    throw AppError.badRequest('This form design can’t be read', 'FORM_DESIGN_INVALID', {
      problems: parsed.error.issues.map((i) => ({ path: i.path, code: 'SHAPE', message: i.message })),
    });
  }
  const fields = await designFields(executor, tenantId, companyId, parsed.data);
  const problems = checkFormDesign(formType, parsed.data, {
    customFields: fields, keepUnknown: new Set(formDesignCustomFieldIds(stored)),
  });
  if (problems.length > 0) {
    throw AppError.badRequest(problems[0]!.message, 'FORM_DESIGN_INVALID', { problems });
  }
  return normalizeDesign(parsed.data);
}

/** The U-130 options a design prints (only those the design decides). */
export function designToLegacy(formType: FormLayoutType, design: FormDesign, base: InvoiceLayoutColumns): LegacyOptions {
  const out: LegacyOptions = {};
  if (formType !== 'statement') {
    const cols = { ...base };
    // A columns list prints only what it names (an entry left out is off).
    for (const k of LEGACY_COLUMN_KEYS) {
      if (!design.columns) continue;
      const entry = design.columns.find((c) => c.key === k);
      cols[k] = !!entry && entry.shown !== false;
    }
    out.lineColumns = cols;
  }
  if (design.showShipTo !== undefined) out.showShipTo = design.showShipTo;
  if (formType === 'invoice' && design.headerFields) {
    const po = design.headerFields.find((h) => h.key === 'poNumber');
    out.showPoNumber = !!po && po.shown !== false;
    const terms = design.headerFields.find((h) => h.key === 'terms');
    out.showTerms = !!terms && terms.shown !== false;
  }
  if (design.accentColor) out.accentColor = design.accentColor;
  return out;
}

/** A design with U-130 option writes laid over it. */
export function legacyIntoDesign(design: FormDesign, input: {
  showShipTo?: boolean; showPoNumber?: boolean; showTerms?: boolean; accentColor?: string; columns?: Partial<InvoiceLayoutColumns>;
}): FormDesign {
  const next: FormDesign = { ...design };
  if (input.columns && next.columns) {
    const sent = input.columns as Record<string, boolean | undefined>;
    next.columns = next.columns.map((c) => {
      const v = c.key ? sent[c.key] : undefined;
      return v === undefined ? c : { ...c, shown: v };
    });
    // A column turned on that the list leaves out is added before the amount.
    for (const k of LEGACY_COLUMN_KEYS) {
      if (sent[k] === true && !next.columns.some((c) => c.key === k)) {
        const at = next.columns.findIndex((c) => c.key === 'amount');
        next.columns.splice(at < 0 ? next.columns.length : at, 0, { key: k, shown: true });
      }
    }
  }
  const setHeader = (key: 'poNumber' | 'terms', shown: boolean | undefined) => {
    if (shown === undefined || !next.headerFields) return;
    if (!next.headerFields.some((h) => h.key === key)) {
      if (shown) next.headerFields = [...next.headerFields, { key, shown: true }];
      return;
    }
    next.headerFields = next.headerFields.map((h) => (h.key === key ? { ...h, shown } : h));
  };
  setHeader('poNumber', input.showPoNumber);
  setHeader('terms', input.showTerms);
  if (input.showShipTo !== undefined) next.showShipTo = input.showShipTo;
  if (input.accentColor !== undefined) next.accentColor = input.accentColor.toUpperCase();
  return next;
}

/** The columns a layout prints: its stored ones over today's form. */
export function layoutColumns(row: { lineColumns?: Partial<InvoiceLayoutColumns> | null } | null | undefined): InvoiceLayoutColumns {
  return { ...DEFAULT_LAYOUT_COLUMNS, ...(row?.lineColumns ?? {}) };
}

/** A layout as the API returns it. */
export function layoutView(row: TemplateRow, invoiceCount?: number) {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.isDefault === true,
    isArchived: row.isArchived === true,
    accentColor: row.accentColor ?? '#2563EB',
    logoUrl: row.logoUrl,
    showShipTo: row.showShipTo ?? false,
    showPoNumber: row.showPoNumber ?? false,
    showTerms: row.showTerms ?? true,
    footerText: row.footerText,
    footerOverrides: row.footerOverrides ?? {},
    columns: layoutColumns(row),
    formType: (row.formType ?? 'invoice') as FormLayoutType,
    design: row.design ?? null,
    resolvedFooters: resolvedFooters(row),
    ...(invoiceCount !== undefined ? { invoiceCount } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function notFound(): AppError {
  return new AppError(404, 'Invoice layout not found', 'INVOICE_LAYOUT_NOT_FOUND');
}

/** A layout of this company (legacy tenant-wide rows are not layouts). */
async function loadLayout(executor: DbOrTx, tenantId: string, companyId: string, id: string): Promise<TemplateRow> {
  const [row] = await executor.select().from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.companyId, companyId), eq(invoiceTemplates.id, id)))
    .limit(1);
  if (!row) throw notFound();
  return row;
}

async function assertNameFree(tx: Tx, tenantId: string, companyId: string, formType: FormLayoutType, name: string, exceptId?: string) {
  // Names are unique per company and form type (U-340): each form has its own "Standard".
  const rows = await tx.select({ id: invoiceTemplates.id }).from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.companyId, companyId),
      eq(invoiceTemplates.formType, formType),
      sql`lower(${invoiceTemplates.name}) = lower(${name})`));
  if (rows.some((r) => r.id !== exceptId)) {
    throw AppError.conflict('An invoice layout with this name already exists', 'INVOICE_LAYOUT_NAME_IN_USE');
  }
}

async function invoiceCounts(executor: DbOrTx, tenantId: string, ids?: string[]): Promise<Map<string, number>> {
  const rows = await executor.select({ id: transactions.layoutId, n: sql<number>`count(*)::int` }).from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), sql`${transactions.layoutId} IS NOT NULL`,
      ne(transactions.status, 'deleted'),
      ...(ids ? [inArray(transactions.layoutId, ids)] : [])))
    .groupBy(transactions.layoutId);
  return new Map(rows.map((r) => [r.id!, r.n]));
}

/** The company's layouts, default first, then by name; each with invoiceCount. Archived ones only with includeArchived. */
export async function listLayouts(
  tenantId: string, companyId: string, userId?: string, opts: { includeArchived?: boolean; formType?: FormLayoutType } = {},
) {
  const formType = opts.formType ?? 'invoice';
  await getOrCreateCompanyDefault(tenantId, companyId, userId, formType);
  const rows = await db.select().from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.companyId, companyId),
      eq(invoiceTemplates.formType, formType),
      ...(opts.includeArchived ? [] : [eq(invoiceTemplates.isArchived, false)])))
    .orderBy(desc(invoiceTemplates.isDefault), asc(sql`lower(${invoiceTemplates.name})`), asc(invoiceTemplates.id));
  const counts = rows.length ? await invoiceCounts(db, tenantId, rows.map((r) => r.id)) : new Map<string, number>();
  return rows.map((r) => layoutView(r, counts.get(r.id) ?? 0));
}

export async function getLayout(tenantId: string, companyId: string, id: string) {
  const row = await loadLayout(db, tenantId, companyId, id);
  const counts = await invoiceCounts(db, tenantId, [id]);
  return layoutView(row, counts.get(id) ?? 0);
}

function footerOverridesOf(input: InvoiceLayoutInput['footerOverrides']): Record<string, string | null> | undefined {
  if (input === undefined) return undefined;
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Record<string, string | null>;
}

/**
 * A new layout of the company, never the default (POST .../:id/default).
 * Omitted options copy the company's default layout; columns sent are laid
 * over the default layout's.
 */
export async function createLayout(tenantId: string, companyId: string, input: InvoiceLayoutInput & { name: string }, userId?: string) {
  const formType = input.formType ?? 'invoice';
  const row = await db.transaction(async (tx) => {
    const design = await assertDesign(tx, tenantId, companyId, formType, input.design);
    await lockCompanyLayouts(tx, tenantId, companyId);
    const base = await ensureCompanyDefault(tx, tenantId, companyId, userId, formType);
    await assertNameFree(tx, tenantId, companyId, formType, input.name);
    // A design sent wins over the U-130 options; else the base layout's design (if any) takes the options sent.
    const baseDesign = design === undefined ? (base.design ?? null) : design;
    const options = {
      accentColor: input.accentColor ?? base.accentColor,
      showShipTo: input.showShipTo ?? base.showShipTo,
      showPoNumber: input.showPoNumber ?? base.showPoNumber,
      showTerms: input.showTerms ?? base.showTerms,
      lineColumns: { ...layoutColumns(base), ...(input.columns ?? {}) },
    };
    const storedDesign = baseDesign && design === undefined ? legacyIntoDesign(baseDesign, input) : baseDesign;
    const [created] = await tx.insert(invoiceTemplates).values({
      tenantId,
      companyId,
      formType,
      name: input.name,
      logoUrl: input.logoUrl !== undefined ? input.logoUrl : base.logoUrl,
      ...options,
      ...(storedDesign ? designToLegacy(formType, storedDesign, options.lineColumns) : {}),
      design: storedDesign,
      footerText: input.footerText !== undefined ? input.footerText : base.footerText,
      footerOverrides: footerOverridesOf(input.footerOverrides) ?? base.footerOverrides ?? {},
      isDefault: false,
    }).returning();
    if (!created) throw AppError.internal('Failed to create the invoice layout');
    await auditLog(tenantId, 'create', 'invoice_template', created.id, null, created, userId, tx);
    return created;
  });
  return layoutView(row, 0);
}

/** Edits a layout; expectedUpdatedAt mismatch is 409 STALE. Columns sent are laid over the stored ones; a footerOverrides map replaces. */
export async function updateLayout(
  tenantId: string, companyId: string, id: string, input: InvoiceLayoutInput & { expectedUpdatedAt?: string }, userId?: string,
) {
  const row = await db.transaction(async (tx) => {
    await lockCompanyLayouts(tx, tenantId, companyId);
    const before = await loadLayout(tx, tenantId, companyId, id);
    ledger.assertNotStale(before, input.expectedUpdatedAt, 'This invoice layout');
    const formType = (before.formType ?? 'invoice') as FormLayoutType;
    const sentDesign = await assertDesign(tx, tenantId, companyId, formType, input.design, before.design);
    if (input.name !== undefined && input.name.toLowerCase() !== before.name.toLowerCase()) {
      await assertNameFree(tx, tenantId, companyId, formType, input.name, id);
    }
    if (input.isArchived === true && before.isDefault) {
      throw AppError.conflict('The default layout can’t be archived. Make another layout the default first.', 'INVOICE_LAYOUT_IS_DEFAULT');
    }
    const overrides = footerOverridesOf(input.footerOverrides);
    // U-340: a design sent replaces the stored one (null = the standard form) and sets the U-130 options it
    // decides; else U-130 options sent are laid over the stored design.
    const nextDesign = sentDesign !== undefined ? sentDesign : before.design ? legacyIntoDesign(before.design, input) : null;
    const columnsAfter = input.columns !== undefined ? { ...layoutColumns(before), ...input.columns } : layoutColumns(before);
    const fromDesign = sentDesign ? designToLegacy(formType, sentDesign, columnsAfter) : {};
    const [updated] = await tx.update(invoiceTemplates).set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.accentColor !== undefined ? { accentColor: input.accentColor } : {}),
      ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
      ...(input.showShipTo !== undefined ? { showShipTo: input.showShipTo } : {}),
      ...(input.showPoNumber !== undefined ? { showPoNumber: input.showPoNumber } : {}),
      ...(input.showTerms !== undefined ? { showTerms: input.showTerms } : {}),
      ...(input.footerText !== undefined ? { footerText: input.footerText } : {}),
      ...(overrides !== undefined ? { footerOverrides: overrides } : {}),
      ...(input.columns !== undefined ? { lineColumns: { ...layoutColumns(before), ...input.columns } } : {}),
      ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
      ...fromDesign,
      ...(sentDesign !== undefined || before.design ? { design: nextDesign } : {}),
      updatedAt: new Date(),
    }).where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, id))).returning();
    await auditLog(tenantId, 'update', 'invoice_template', id, before, updated, userId, tx);
    return updated!;
  });
  return getLayout(tenantId, companyId, row.id);
}

/** Makes a layout the company default; invoices without their own layout print with it. */
export async function setDefaultLayout(tenantId: string, companyId: string, id: string, userId?: string) {
  await db.transaction(async (tx) => {
    await lockCompanyLayouts(tx, tenantId, companyId);
    const target = await loadLayout(tx, tenantId, companyId, id);
    if (target.isDefault) return;
    if (target.isArchived) {
      throw AppError.conflict('An archived layout can’t be the default. Unarchive it first.', 'INVOICE_LAYOUT_ARCHIVED');
    }
    const formType = (target.formType ?? 'invoice') as FormLayoutType;
    const previous = await ensureCompanyDefault(tx, tenantId, companyId, userId, formType);
    const now = new Date();
    // Unset, then set, so the one-default index never sees two.
    await tx.update(invoiceTemplates).set({ isDefault: false, updatedAt: now })
      .where(and(sameScopeDefaults(tenantId, companyId, formType), ne(invoiceTemplates.id, id)));
    await tx.update(invoiceTemplates).set({ isDefault: true, updatedAt: now })
      .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, id)));
    await auditLog(tenantId, 'update', 'invoice_template', id, { isDefault: false, previousDefaultId: previous.id }, { isDefault: true }, userId, tx);
  });
  return getLayout(tenantId, companyId, id);
}

/**
 * An invoice's layoutId as sent (U-130): undefined keeps, null is the
 * company default, an id must be a layout of the company (400
 * INVOICE_LAYOUT_NOT_FOUND) that is not archived (400
 * INVOICE_LAYOUT_ARCHIVED) — unless it is `keepId`, the layout the invoice
 * (or client) already has, which keeps working after it is archived.
 */
export async function assertInvoiceLayout(
  executor: DbOrTx, tenantId: string, layoutId: string | null | undefined, companyId: string | null | undefined, keepId?: string | null,
  formType: FormLayoutType = 'invoice',
) {
  if (layoutId === undefined || layoutId === null) return;
  const [row] = await executor.select({
    id: invoiceTemplates.id, companyId: invoiceTemplates.companyId, isArchived: invoiceTemplates.isArchived, formType: invoiceTemplates.formType,
  })
    .from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, layoutId))).limit(1);
  if (!row || (row.companyId ?? null) !== (companyId ?? null)) {
    throw AppError.badRequest('That invoice layout does not exist in this company', 'INVOICE_LAYOUT_NOT_FOUND', { layoutId });
  }
  // U-340: a layout of the document's own form. Sales receipts and credit
  // memos also take an invoice layout (what they took before form-layouts-v2).
  const rowType = (row.formType ?? 'invoice') as FormLayoutType;
  const fits = rowType === formType || (rowType === 'invoice' && (formType === 'sales_receipt' || formType === 'credit_memo'));
  if (!fits && layoutId !== keepId) {
    throw AppError.badRequest(`That layout is for another kind of form (${rowType}). Choose a ${formType.replace('_', ' ')} layout.`,
      'INVOICE_LAYOUT_WRONG_FORM', { layoutId, formType: rowType, expected: formType });
  }
  if (row.isArchived && layoutId !== keepId) {
    throw AppError.badRequest('That invoice layout is archived. Unarchive it or choose another layout.', 'INVOICE_LAYOUT_ARCHIVED', { layoutId });
  }
}

/**
 * The layout a client's new invoice starts on (U-130): the client's
 * defaultInvoiceLayoutId while it is an unarchived layout of the company,
 * else null (the company default).
 */
export async function clientDefaultLayoutId(
  executor: DbOrTx, tenantId: string, client: { defaultInvoiceLayoutId?: string | null } | null | undefined, companyId: string | null | undefined,
): Promise<string | null> {
  const id = client?.defaultInvoiceLayoutId;
  if (!id) return null;
  const [row] = await executor.select({ companyId: invoiceTemplates.companyId, isArchived: invoiceTemplates.isArchived }).from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, id))).limit(1);
  return row && !row.isArchived && (row.companyId ?? null) === (companyId ?? null) ? id : null;
}

/**
 * Whether the company has a layout of a form type (U-340). Until it has
 * one, new sales receipts and credit memos take the client's default
 * invoice layout, as before form-layouts-v2.
 */
export async function hasLayoutsOf(executor: DbOrTx, tenantId: string, companyId: string | null | undefined, formType: FormLayoutType) {
  if (!companyId) return false;
  const [row] = await executor.select({ id: invoiceTemplates.id }).from(invoiceTemplates)
    .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.companyId, companyId), eq(invoiceTemplates.formType, formType)))
    .limit(1);
  return !!row;
}

/**
 * The layout a document prints with: its own (when still a layout of its
 * company), else the company default of its form type (U-340), else the
 * invoice default.
 */
export async function layoutForDocument(
  tenantId: string, txn: { layoutId?: string | null; companyId: string | null }, formType: FormLayoutType,
) {
  if (txn.layoutId) {
    const [row] = await db.select().from(invoiceTemplates)
      .where(and(eq(invoiceTemplates.tenantId, tenantId), eq(invoiceTemplates.id, txn.layoutId))).limit(1);
    if (row && (row.companyId ?? null) === (txn.companyId ?? null)) return row;
  }
  return getDefault(tenantId, txn.companyId ?? undefined, formType);
}

/** The layout an invoice prints with: its own (when still a layout of its company), else the company default. */
export async function layoutForInvoice(tenantId: string, txn: { layoutId?: string | null; companyId: string | null }) {
  return layoutForDocument(tenantId, txn, 'invoice');
}
