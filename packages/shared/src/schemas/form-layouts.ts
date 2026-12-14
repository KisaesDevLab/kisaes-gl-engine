// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { z } from 'zod';

// Form layouts v2 (U-340 form-layouts-v2). A layout (invoice_templates row)
// prints one kind of form: an invoice, a sales receipt, a credit memo or a
// customer statement. Its design says how: the title, which header details
// and line columns print, in what order and under what names, line and
// customer custom fields by definition id, the logo position, the accent,
// the font (IBM Plex Sans or Serif) and a printer nudge. U-340a
// (form-layouts-project-v1): invoices, sales receipts and credit memos may
// also show the header detail `project`, the document's header project.
//
// Options plus a preview, never free placement. Amounts and totals always
// print: a money column can't be hidden or made narrower than its standard
// width, and totals aren't in a design at all.
//
// Lengths are whole tenths of a millimetre (the 0.5 in nudge is 127; the
// printable width of a Letter page with 0.5 in margins is 1905).

export const FORM_LAYOUT_TYPES = ['invoice', 'sales_receipt', 'credit_memo', 'statement'] as const;
export type FormLayoutType = (typeof FORM_LAYOUT_TYPES)[number];

export const FORM_DESIGN_VERSION = 1;
/** The printable width of a Letter page with 0.5 in margins (190.5 mm). */
export const FORM_PRINT_WIDTH = 1905;
/** The most a form may be nudged each way (0.5 in). */
export const FORM_NUDGE_MAX = 127;
/** A Letter sheet (width, height) and where a form prints on it (left, top, right, bottom). */
export const FORM_PAGE = [2159, 2794] as const;
export const FORM_CONTENT = [127, 60, 2032, 2700] as const;
export const FORM_MAX_HEADER_FIELDS = 5;
export const FORM_MAX_COLUMNS = 8;
export const FORM_TITLE_MAX = 40;
export const FORM_LABEL_MAX = 30;
/** The standard width of a custom-field column (30 mm). */
export const FORM_CUSTOM_COLUMN_WIDTH = 300;

export const FORM_SALES_COLUMNS = ['item', 'description', 'serviceDate', 'quantity', 'rate', 'amount'] as const;
export const FORM_STATEMENT_COLUMNS = ['date', 'transaction', 'dueDate', 'amount', 'openAmount', 'balance'] as const;
export const FORM_COLUMN_KEYS = [
  'item', 'description', 'serviceDate', 'quantity', 'rate', 'amount', 'date', 'transaction', 'dueDate', 'openAmount', 'balance',
] as const;
export type FormColumnKey = (typeof FORM_COLUMN_KEYS)[number];

export const FORM_HEADER_KEYS = [
  'number', 'date', 'dueDate', 'terms', 'poNumber', 'paymentMethod', 'reference', 'statementDate', 'previousBalance', 'amountDue',
  // U-340a (form-layouts-project-v1): the document's header project (projects-v1).
  'project',
] as const;
export type FormHeaderKey = (typeof FORM_HEADER_KEYS)[number];

export const FORM_LOGO_POSITIONS = ['right', 'center', 'left', 'none'] as const;
export const FORM_FONTS = ['sans', 'serif'] as const;

/** Money columns always print and are never narrowed. */
export const FORM_MONEY_COLUMNS: readonly FormColumnKey[] = ['amount', 'openAmount', 'balance'];

const label = z.string().max(200).nullable().optional()
  .describe(`the printed name (at most ${FORM_LABEL_MAX} characters once trimmed); null, blank or absent is the standard name`);

const customFieldId = z.string().uuid()
  .describe('a custom field definition id (custom-fields-v1): line fields as columns, customer fields as header details. '
    + 'It must be a field of the company (a field deleted after the design was saved is kept); an archived or deleted field doesn’t print');

export const formHeaderEntrySchema = z.object({
  key: z.enum(FORM_HEADER_KEYS).optional(),
  customFieldId: customFieldId.optional(),
  shown: z.boolean().optional().describe('absent = shown'),
  label,
}).strict();

export const formColumnEntrySchema = z.object({
  key: z.enum(FORM_COLUMN_KEYS).optional(),
  customFieldId: customFieldId.optional(),
  shown: z.boolean().optional().describe('absent = shown'),
  label,
  widthTenthsMm: z.number().int().min(0).max(FORM_PRINT_WIDTH).nullable().optional()
    .describe('tenths of a millimetre; null or absent = the standard width. Description and Transaction take the rest and have none'),
}).strict();

/** A form design, version 1 (invoice_templates.design). */
export const formDesignSchema = z.object({
  version: z.literal(FORM_DESIGN_VERSION),
  title: z.string().max(200).nullable().optional()
    .describe(`the printed title (at most ${FORM_TITLE_MAX} characters once trimmed); null or blank = the form's standard title`),
  headerFields: z.array(formHeaderEntrySchema).max(40).optional()
    .describe('header details in print order; details left out print as on the standard form when required, else not'),
  columns: z.array(formColumnEntrySchema).max(40).optional()
    .describe('line columns in print order (statements: both tables’ columns in one list); money columns always print'),
  showShipTo: z.boolean().optional(),
  logoPosition: z.enum(FORM_LOGO_POSITIONS).optional(),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Must be a 6-digit hex color').nullable().optional(),
  font: z.enum(FORM_FONTS).optional().describe('IBM Plex Sans or IBM Plex Serif'),
  nudge: z.object({
    xTenthsMm: z.number().int().min(-FORM_NUDGE_MAX).max(FORM_NUDGE_MAX),
    yTenthsMm: z.number().int().min(-FORM_NUDGE_MAX).max(FORM_NUDGE_MAX),
  }).strict().optional().describe('moves the whole form (right and down are positive), at most 0.5 in each way, and never off the sheet'),
}).strict();

export type FormDesign = z.infer<typeof formDesignSchema>;
export type FormHeaderEntry = z.infer<typeof formHeaderEntrySchema>;
export type FormColumnEntry = z.infer<typeof formColumnEntrySchema>;

// ─── Rules per form type ─────────────────────────────────────────────

type Table = 'lines' | 'statement_open_item' | 'statement_activity';

function tablesOf(form: FormLayoutType): Table[] {
  return form === 'statement' ? ['statement_open_item', 'statement_activity'] : ['lines'];
}

export function columnFitsForm(key: FormColumnKey, form: FormLayoutType): boolean {
  if (key === 'amount') return true;
  return form === 'statement'
    ? (FORM_STATEMENT_COLUMNS as readonly string[]).includes(key)
    : (FORM_SALES_COLUMNS as readonly string[]).includes(key);
}

export function headerFitsForm(key: FormHeaderKey, form: FormLayoutType): boolean {
  switch (key) {
    case 'number': return true;
    case 'date': return form !== 'statement';
    case 'dueDate': case 'terms': case 'poNumber': return form === 'invoice';
    case 'paymentMethod': case 'reference': return form === 'sales_receipt';
    case 'project': return form !== 'statement';
    default: return form === 'statement';
  }
}

export function headerRequired(key: FormHeaderKey, form: FormLayoutType): boolean {
  return form === 'statement'
    ? key === 'statementDate' || key === 'previousBalance' || key === 'amountDue'
    : key === 'number' || key === 'date';
}

/** Never hidden: money columns and the statement's transaction column. */
export function columnCanHide(key: FormColumnKey): boolean {
  return !FORM_MONEY_COLUMNS.includes(key) && key !== 'transaction';
}

function printsIn(key: FormColumnKey | 'custom', table: Table): boolean {
  if (table === 'lines') return key === 'custom' || (FORM_SALES_COLUMNS as readonly string[]).includes(key);
  if (table === 'statement_open_item') return ['date', 'transaction', 'dueDate', 'amount', 'openAmount'].includes(key);
  return ['date', 'transaction', 'amount', 'balance'].includes(key);
}

/** Width on the standard form; null for the column that takes the rest. */
export function standardColumnWidth(key: FormColumnKey | 'custom', table: Table): number | null {
  switch (key) {
    case 'description': case 'transaction': return null;
    case 'serviceDate': case 'quantity': return 220;
    case 'rate': return 300;
    case 'date': case 'dueDate': return 280;
    case 'custom': return FORM_CUSTOM_COLUMN_WIDTH;
    case 'amount':
      if (table === 'lines') return 355;
      return table === 'statement_open_item' ? 410 : 350;
    case 'openAmount': return table === 'statement_open_item' ? 410 : 350;
    default: return 350; // item; balance
  }
}

/** The narrowest a column may be; a money column's floor is its standard width. */
export function minColumnWidth(key: FormColumnKey | 'custom', table: Table): number {
  if (key !== 'custom' && FORM_MONEY_COLUMNS.includes(key)) return standardColumnWidth(key, table) ?? FORM_PRINT_WIDTH;
  switch (key) {
    case 'description': case 'transaction': return 300;
    case 'item': case 'rate': return 200;
    case 'quantity': case 'serviceDate': case 'date': case 'dueDate': return 180;
    default: return 150;
  }
}

export interface FormDesignProblem {
  path: (string | number)[];
  code: string;
  message: string;
}

const trimmedLength = (s: string | null | undefined) => (s ?? '').trim().length;

/** What the design check needs to know of a custom field (custom-fields-v1). */
export interface FormDesignFieldDef {
  appliesTo: string;
  /** Line fields: the forms that show it (null = every line form). */
  lineForms: readonly string[] | null;
  isArchived: boolean;
}

/** A custom field prints as a header detail: a customer field. */
export function fieldFitsHeader(def: FormDesignFieldDef): boolean {
  return def.appliesTo === 'customer';
}

/** A custom field prints as a column of this form: a line field shown on the form's lines. */
export function fieldFitsColumn(def: FormDesignFieldDef, form: FormLayoutType): boolean {
  return form !== 'statement' && def.appliesTo === 'line' && (def.lineForms == null || def.lineForms.includes(form));
}

/**
 * Every problem that stops a design being saved for a form type. A missing
 * built-in entry is fine (required ones print anyway).
 *
 * Custom fields: with `customFields` (the company's definitions by
 * lower-case id), a header detail must name a customer field and a column a
 * line field shown on this form (else CUSTOM_FIELD_WRONG_SCOPE), and an id
 * that isn't one of them is CUSTOM_FIELD_UNKNOWN unless it is in
 * `keepUnknown` (ids the stored design already had: a field deleted since is
 * kept and doesn't print). Only active fields of the right kind count toward
 * the column and header limits, as they are the ones that print (archived
 * ones are kept). Without `customFields`, ids are checked for shape only and
 * all of them count.
 */
export function checkFormDesign(
  form: FormLayoutType,
  design: FormDesign,
  opts: { customFields?: ReadonlyMap<string, FormDesignFieldDef>; keepUnknown?: ReadonlySet<string> } = {},
): FormDesignProblem[] {
  const out: FormDesignProblem[] = [];
  const add = (path: (string | number)[], code: string, message: string) => out.push({ path, code, message });
  const defs = opts.customFields;
  /** Checks a placed custom field; returns whether it prints (and so counts). */
  const placed = (id: string, path: (string | number)[], fits: (d: FormDesignFieldDef) => boolean, wrong: string): boolean => {
    if (!defs) return true;
    const def = defs.get(id.toLowerCase());
    if (!def) {
      if (!opts.keepUnknown?.has(id.toLowerCase())) add(path, 'CUSTOM_FIELD_UNKNOWN', 'This custom field doesn’t exist in this company');
      return false;
    }
    if (!fits(def)) {
      add(path, 'CUSTOM_FIELD_WRONG_SCOPE', wrong);
      return false;
    }
    return !def.isArchived;
  };

  if (trimmedLength(design.title) > FORM_TITLE_MAX) add(['title'], 'TITLE_TOO_LONG', `The title can be at most ${FORM_TITLE_MAX} characters`);

  // Header details.
  const headerSeen = new Set<string>();
  let headerShown = 0;
  (design.headerFields ?? []).forEach((h, i) => {
    if ((h.key === undefined) === (h.customFieldId === undefined)) {
      add(['headerFields', i], 'ENTRY_KEY', 'A header detail names either a key or a customFieldId');
      return;
    }
    const id = h.key ?? `cf:${h.customFieldId!.toLowerCase()}`;
    if (headerSeen.has(id)) add(['headerFields', i], 'DUPLICATE', 'A header detail can be listed once');
    headerSeen.add(id);
    if (trimmedLength(h.label) > FORM_LABEL_MAX) add(['headerFields', i, 'label'], 'LABEL_TOO_LONG', `A label can be at most ${FORM_LABEL_MAX} characters`);
    const shown = h.shown !== false;
    if (h.key) {
      if (!headerFitsForm(h.key, form)) add(['headerFields', i, 'key'], 'NOT_FOR_FORM', `${h.key} isn’t a detail of this form`);
      else if (!shown && headerRequired(h.key, form)) add(['headerFields', i, 'shown'], 'REQUIRED', `${h.key} always prints`);
      if (shown || headerRequired(h.key, form)) headerShown += 1;
    } else {
      const prints = placed(h.customFieldId!, ['headerFields', i, 'customFieldId'], fieldFitsHeader,
        'A header detail can show a customer custom field only');
      if (shown && prints) headerShown += 1;
    }
  });
  // Required details a design leaves out still print.
  for (const k of FORM_HEADER_KEYS) {
    if (headerFitsForm(k, form) && headerRequired(k, form) && !headerSeen.has(k)) headerShown += 1;
  }
  if (headerShown > FORM_MAX_HEADER_FIELDS) {
    add(['headerFields'], 'TOO_MANY', `At most ${FORM_MAX_HEADER_FIELDS} header details can print`);
  }

  // Columns.
  const colSeen = new Set<string>();
  type Col = { key: FormColumnKey | 'custom'; shown: boolean; width: number | null };
  const cols: Col[] = [];
  (design.columns ?? []).forEach((c, i) => {
    if ((c.key === undefined) === (c.customFieldId === undefined)) {
      add(['columns', i], 'ENTRY_KEY', 'A column names either a key or a customFieldId');
      return;
    }
    const id = c.key ?? `cf:${c.customFieldId!.toLowerCase()}`;
    if (colSeen.has(id)) add(['columns', i], 'DUPLICATE', 'A column can be listed once');
    colSeen.add(id);
    if (trimmedLength(c.label) > FORM_LABEL_MAX) add(['columns', i, 'label'], 'LABEL_TOO_LONG', `A label can be at most ${FORM_LABEL_MAX} characters`);
    const shown = c.shown !== false;
    const width = c.widthTenthsMm ?? null;
    if (c.key) {
      if (!columnFitsForm(c.key, form)) {
        add(['columns', i, 'key'], 'NOT_FOR_FORM', `${c.key} isn’t a column of this form`);
        return;
      }
      if (!shown && !columnCanHide(c.key)) add(['columns', i, 'shown'], 'REQUIRED', `${c.key} always prints`);
      if (width !== null) {
        const flex = c.key === 'description' || c.key === 'transaction';
        if (flex || !tablesOf(form).every((t) => width >= minColumnWidth(c.key!, t))) {
          add(['columns', i, 'widthTenthsMm'], 'WIDTH_OUT_OF_RANGE', flex
            ? `${c.key} takes the width the other columns leave`
            : `${c.key} can’t be narrower than ${Math.max(...tablesOf(form).map((t) => minColumnWidth(c.key!, t)))} tenths of a millimetre`);
        }
      }
      cols.push({ key: c.key, shown: shown || !columnCanHide(c.key), width });
    } else {
      const wrong = 'A column can show a line custom field of this form only';
      if (form === 'statement') {
        add(['columns', i, 'customFieldId'], 'CUSTOM_FIELD_WRONG_SCOPE', wrong);
        return;
      }
      const prints = placed(c.customFieldId!, ['columns', i, 'customFieldId'], (d) => fieldFitsColumn(d, form), wrong);
      if (width !== null && width < minColumnWidth('custom', 'lines')) {
        add(['columns', i, 'widthTenthsMm'], 'WIDTH_OUT_OF_RANGE', `A column can’t be narrower than ${minColumnWidth('custom', 'lines')} tenths of a millimetre`);
      }
      if (shown && prints) cols.push({ key: 'custom', shown: true, width });
    }
  });
  // Required columns a design leaves out still print.
  const required: FormColumnKey[] = form === 'statement' ? ['transaction', 'amount', 'openAmount', 'balance'] : ['amount'];
  for (const k of required) if (!colSeen.has(k)) cols.push({ key: k, shown: true, width: null });

  for (const table of tablesOf(form)) {
    const on = cols.filter((c) => c.shown && printsIn(c.key, table));
    // Item and Description both off: Description prints anyway.
    if (table === 'lines' && !on.some((c) => c.key === 'item' || c.key === 'description')) {
      on.push({ key: 'description', shown: true, width: null });
    }
    if (on.length > FORM_MAX_COLUMNS) {
      add(['columns'], 'TOO_MANY', `At most ${FORM_MAX_COLUMNS} columns can print`);
      break;
    }
    const flexKey = table === 'lines' ? (on.some((c) => c.key === 'description') ? 'description' : 'item') : 'transaction';
    let need = 0;
    for (const c of on) {
      if (c.key === flexKey) need += minColumnWidth(c.key, table);
      else if (c.key !== 'custom' && FORM_MONEY_COLUMNS.includes(c.key)) {
        need += Math.max(c.width ?? 0, minColumnWidth(c.key, table));
      } else need += minColumnWidth(c.key, table);
    }
    if (need > FORM_PRINT_WIDTH) {
      add(['columns'], 'COLUMNS_DONT_FIT', 'The columns don’t fit across the page');
      break;
    }
  }

  if (design.nudge) {
    const [left, top, right, bottom] = FORM_CONTENT;
    const { xTenthsMm: dx, yTenthsMm: dy } = design.nudge;
    if (left + dx < 0 || top + dy < 0 || right + dx > FORM_PAGE[0] || bottom + dy > FORM_PAGE[1]) {
      add(['nudge'], 'NUDGE_OFF_PAGE', 'The nudge moves part of the form off the sheet');
    }
  }
  return out;
}

/** The custom field ids a design names (header details and columns). */
export function formDesignCustomFieldIds(design: FormDesign | null | undefined): string[] {
  if (!design) return [];
  return [...(design.headerFields ?? []), ...(design.columns ?? [])]
    .map((e) => e.customFieldId?.toLowerCase())
    .filter((x): x is string => typeof x === 'string');
}
