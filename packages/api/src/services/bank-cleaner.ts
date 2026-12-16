// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * The built-in bank line name cleaner (feed-fields-v1). Offline, no AI.
 *
 * Turns a raw US bank descriptor into a readable name for the feed list:
 * "POS PURCHASE BLUE BOTTLE COFFEE #0412 OAKLAND CA" → "Blue Bottle Coffee".
 * It runs after the check-image payee, the cleanup rules and history (the
 * import and re-clean pipelines), and only when it is switched on
 * (builtInCleanerOn). It never feeds the categorization-history key: that
 * stays utils/bank-name-cleaner's cleanBankDescription, so learned history
 * keeps matching.
 *
 * What it removes: bank boilerplate in front (ELECTRONIC WITHDRAWAL, POS
 * PURCHASE, ACH DEBIT, DEBIT CARD PURCHASE, CHECKCARD, PURCHASE AUTHORIZED
 * ON 12/03 and the like), ACH fields (PPD / CCD / WEB ID, INDN, CO ID, ORIG
 * CO NAME: keeps the company name), card masks (XXXX1234, *1234), dates,
 * reference ids (long digit runs, codes mixing letters and digits, REF# /
 * CONF# / TRACE# and their values), phone numbers, store numbers (#4411),
 * web addresses, a trailing state and, when two name words stay, the city.
 * It title-cases what is left, keeping LLC, USA and the like.
 *
 * What it never does (Q-P26.1b): cut a name down to one word. A removal of a
 * word that might be part of the name (a city, a trailing PAYMENT) is made
 * only when the name keeps at least two words, or when it had only one name
 * word to begin with ("COMCAST PAYMENT" → "Comcast"). Transfers keep their
 * phrase ("Online Transfer to Card x1234"), checks keep their number
 * ("Check 1005"). It returns null when nothing but bank words is left (one
 * generic word such as "Deposit", or nothing): the caller then keeps the
 * previous step's name. Running it on its own output changes nothing.
 */

import { isDesktop } from '../desktop/profile.js';

/**
 * Whether the import and re-clean pipelines use this cleaner for the line
 * name. Env FEED_NAME_CLEANER: "builtin" on, "legacy" off; unset = on for a
 * desktop install and off elsewhere, so a server keeps its names until it
 * opts in.
 */
export function builtInCleanerOn(): boolean {
  const v = (process.env['FEED_NAME_CLEANER'] ?? '').trim().toLowerCase();
  if (v === 'builtin') return true;
  if (v === 'legacy') return false;
  return isDesktop();
}

// Words a bank prints that name nobody. A result made of one of these alone is null.
const GENERIC = new Set([
  'ONLINE', 'MOBILE', 'INTERNET', 'WEB', 'PHONE', 'ELECTRONIC', 'ELEC', 'CHECK', 'CHK', 'CK', 'DEPOSIT', 'DEP', 'ATM',
  'BRANCH', 'TELLER', 'TRANSFER', 'XFER', 'TRSF', 'PAYMENT', 'PMT', 'PYMT', 'AUTOPAY', 'PURCHASE', 'DEBIT', 'CREDIT',
  'TRANSACTION', 'CARD', 'BANK', 'ACCOUNT', 'ACCT', 'POS', 'ACH', 'WIRE', 'EFT', 'PENDING', 'HOLD', 'RECURRING',
  'WITHDRAWAL', 'WITHDRAWL', 'WDRL', 'FEE', 'FEES', 'CHARGE', 'INTEREST', 'MISC', 'OTHER', 'TO', 'FROM', 'FOR', 'THE',
  'OF', 'ON', 'AT', 'IN', 'AND', 'THANK', 'YOU', 'ID', 'REF', 'CONF', 'NO', 'NUM', 'NUMBER', 'BILL', 'PAY', 'DBT',
  'CRD', 'VISA', 'MC', 'MASTERCARD', 'CHECKCARD', 'PREAUTHORIZED', 'AUTHORIZED', 'EXTERNAL', 'EXT', 'INTERNAL',
]);

// Boilerplate a bank puts in front, longest first (matched as whole words, any case).
const PREFIXES = [
  'PURCHASE AUTHORIZED ON', 'PURCHASE AUTH ON', 'RECURRING PAYMENT AUTHORIZED ON', 'DEBIT CARD PURCHASE -',
  'DEBIT CARD PURCHASE', 'DEBIT CARD PMT', 'DEBIT CARD DEBIT', 'DEBIT CARD', 'VISA DEBIT PURCHASE', 'VISA DEBIT',
  'VISA PURCHASE', 'CHECK CARD PURCHASE', 'CHECKCARD PURCHASE', 'CHECK CARD', 'CHECKCARD', 'DBT CRD', 'POS PURCHASE',
  'POS DEBIT', 'POS WITHDRAWAL', 'POS', 'POINT OF SALE DEBIT', 'ELECTRONIC WITHDRAWAL', 'ELECTRONIC DEPOSIT',
  'ELECTRONIC PAYMENT', 'ELECTRONIC PMT', 'ELECTRONIC DEBIT', 'ELECTRONIC CREDIT', 'ELEC WITHDRAWAL', 'ELECTRONIC',
  'EXTERNAL WITHDRAWAL', 'EXTERNAL DEPOSIT', 'EXT WITHDRAWAL', 'EXT DEPOSIT', 'ACH DEBIT', 'ACH CREDIT',
  'ACH WITHDRAWAL', 'ACH DEPOSIT', 'ACH PMT', 'ACH PAYMENT', 'ACH', 'PREAUTHORIZED DEBIT', 'PREAUTHORIZED ACH DEBIT',
  'PREAUTHORIZED', 'PRE-AUTHORIZED', 'RECURRING DEBIT', 'RECURRING PAYMENT', 'RECURRING', 'PURCHASE RETURN',
  'PURCHASE', 'WITHDRAWAL', 'DEBIT', 'PENDING', 'MEMO POST',
].map((p) => p.split(' '));

// Card processors in front of the merchant ("SQ *BLUE BOTTLE").
const PROCESSOR = /^(SQ|TST|SP|SQU)$/i;

// Phrases kept whole: they describe a movement, not a merchant.
const TRANSFER_HEAD = /^(ONLINE|MOBILE|INTERNET|WEB|ONLINE BANKING|BANKING|BOOK|INTERNAL|EXTERNAL|FUNDS|ACCOUNT)?\s*(TRANSFER|XFER|TRSF)\b/i;
const CHECK_WORD = /^(CHECK|CHK|CK|CHEQUE)$/i;

// Labels whose value is a reference, not a name.
const REF_LABELS = new Set([
  'REF', 'REF#', 'REFERENCE', 'REFNUM', 'CONF', 'CONF#', 'CONFIRMATION', 'TRACE', 'TRACE#', 'TRN', 'TXN', 'TRANS',
  'AUTH', 'AUTH#', 'SEQ', 'ID', 'ID#', 'TRANSACTION#', 'TRANS#', 'TRANSACTION', 'APPROVAL',
]);
const ACH_SEC = new Set(['PPD', 'CCD', 'WEB', 'TEL', 'CTX', 'ARC', 'BOC', 'POP', 'RCK', 'IAT', 'CIE']);

// US states and territories. CO, IN, ME, OR, OK, HI, PA and DE are words or
// company suffixes too: they count as a state only on a card-style line (one
// that had a store number, a card number or mask, a date or a time removed).
const AMBIGUOUS_STATES = new Set(['CO', 'IN', 'ME', 'OR', 'OK', 'HI', 'PA', 'DE']);
const STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CT', 'FL', 'GA', 'ID', 'IL', 'IA', 'KS', 'KY', 'LA', 'MD', 'MA', 'MI', 'MN',
  'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
  'VA', 'WA', 'WV', 'WI', 'WY', 'DC', 'PR',
]);
// First words of two-word city names ("SAN JOSE", "ST LOUIS").
const CITY_HEAD = new Set(['SAN', 'SANTA', 'LOS', 'LAS', 'NEW', 'ST', 'ST.', 'SAINT', 'FORT', 'FT', 'EL', 'PALM', 'PORT',
  'MOUNT', 'MT', 'NORTH', 'SOUTH', 'EAST', 'WEST', 'LAKE', 'GRAND', 'SALT', 'CORPUS', 'BATON', 'COLORADO', 'OKLAHOMA',
  'KANSAS', 'JERSEY', 'LONG', 'BEVERLY', 'CEDAR', 'COLLEGE', 'DES', 'GREEN', 'FALLS', 'GLEN']);

// Trailing transaction words (removed only when a name word stays before them).
const TRAILING_TXN = new Set(['PAYMENT', 'PAYMENTS', 'PMT', 'PYMT', 'AUTOPAY', 'AUTO', 'PURCHASE', 'DEBIT', 'ONLINE',
  'WEB', 'BILLPAY', 'RECURRING', 'PAYMENTREC', 'PPD', 'CCD', 'TEL']);

// Kept in capitals by the title case.
const ACRONYMS = new Set(['LLC', 'LLP', 'PLLC', 'USA', 'ATM', 'IRS', 'ADP', 'CPA', 'DBA', 'UPS', 'USPS', 'CVS', 'BP', 'TV',
  'HVAC', 'PC', 'NYC', 'DMV', 'IKEA', 'AAA', 'ABC', 'BBQ', 'HOA', 'II', 'III', 'IV', 'KFC', 'NAPA']);
// Brands whose own capitals title case would lose.
const BRANDS: Record<string, string> = {
  PAYPAL: 'PayPal', EBAY: 'eBay', FEDEX: 'FedEx', DOORDASH: 'DoorDash', YOUTUBE: 'YouTube', LINKEDIN: 'LinkedIn',
  GITHUB: 'GitHub', IPHONE: 'iPhone', ITUNES: 'iTunes', HUBSPOT: 'HubSpot', WEWORK: 'WeWork', JETBLUE: 'JetBlue',
};
const SMALL = new Set(['TO', 'FROM', 'OF', 'AND', 'FOR', 'THE', 'AT', 'ON', 'IN', 'BY', 'WITH']);

const hasLetter = (t: string) => /\p{L}/u.test(t);
const lettersOf = (t: string) => t.replace(/[^\p{L}]/gu, '').toUpperCase();
const isGeneric = (t: string) => { const l = lettersOf(t); return l.length === 0 || GENERIC.has(l); };
/** A word that can name someone: has a letter and is not a bank word. */
const isNameWord = (t: string) => hasLetter(t) && !isGeneric(t);

const isDate = (t: string) => /^\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?$/.test(t) || /^\d{4}-\d{2}-\d{2}$/.test(t);
const isMask = (t: string) => /^(?:[X*#•.]{2,}|X+-?|\*)\d{2,6}$/i.test(t) || /^\.{3}\d{2,6}$/.test(t) || /^[A-Z]{1,2}#\d{3,}$/i.test(t);
const isPhone = (t: string) => /^(1-)?\(?\d{3}\)?[-.]\d{3}[-.]\d{2,4}$/.test(t) || /^\d{3}-\d{4,}$/.test(t);
const isStoreNo = (t: string) => /^#\s?\d+$/.test(t) || /^(NO\.?|NUM)\d+$/i.test(t);
/** A reference code: a long digit run, or letters and digits mixed (Q1234, 2K3L45, IB0X7GMH9Q). */
function isRefCode(t: string): boolean {
  const core = t.replace(/^[#:]+|[:,.;]+$/g, '');
  if (/^\d{5,}$/.test(core)) return true;
  if (!/^[A-Z0-9-]+$/i.test(core)) return false;
  const digits = (core.match(/\d/g) ?? []).length;
  const letters = (core.match(/[A-Z]/gi) ?? []).length;
  if (digits === 0 || letters === 0) return false;
  // 7-ELEVEN, 24HOUR, 3M stay: one or two digits in a short word are a name.
  return digits >= 4 || (core.length >= 6 && digits >= 2 && !/-/.test(core));
}
const isUrlish = (t: string) => /\//.test(t) || /^WWW\./i.test(t) || /@/.test(t);
const isTime = (t: string) => /^\d{1,2}(:\d{2})?(AM|PM)$/i.test(t);

/** Splits off a web suffix: "NETFLIX.COM" → "NETFLIX". */
function stripDomain(t: string): string {
  return t.replace(/\.(COM|NET|ORG|IO|CO|US|BIZ|APP)(\/.*)?$/i, '');
}

function titleWord(w: string, first: boolean): string {
  if (/\p{Ll}/u.test(w)) return w; // already mixed case: the bank (or an earlier pass) chose it
  const up = w.toUpperCase();
  if (BRANDS[up]) return BRANDS[up]!;
  if (ACRONYMS.has(up) || /&/.test(w)) return up;
  if (!first && SMALL.has(up)) return up.toLowerCase();
  if (/^X\d+$/i.test(w)) return `x${w.slice(1)}`;
  let out = w.toLowerCase().replace(/(^|[^\p{L}\p{N}'’])(\p{L})/gu, (_m, b: string, ch: string) => b + ch.toUpperCase());
  // O'REILLY → O'Reilly (one letter before the quote); JOE'S stays Joe's.
  out = out.replace(/(^|[^\p{L}])(\p{L})(['’])(\p{L}{2,})/gu, (_m, b: string, a: string, q: string, rest: string) => b + a + q + rest.charAt(0).toUpperCase() + rest.slice(1));
  // MCDONALDS → McDonalds, MCKESSON → McKesson.
  if (/^Mc\p{L}{3,}/u.test(out)) out = 'Mc' + out.charAt(2).toUpperCase() + out.slice(3);
  return out;
}

/** How many words of `ws` can name someone. */
function nameWords(ws: string[]): number { return ws.filter(isNameWord).length; }

/**
 * The cleaned name of a raw bank descriptor, or null when only bank words
 * are left (then the caller keeps the previous step's name).
 */
export function cleanBankLineName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.replace(/&amp;/gi, '&').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!s) return null;

  // ACH company name field: "ORIG CO NAME:GUSTO ORIG ID:..." → "GUSTO".
  const orig = /ORIG CO NAME:\s*(.+?)\s*(?=\b(?:ORIG ID|CO ID|DESC DATE|CO ENTRY|SEC|TRACE|EED|IND ID|IND NAME|TRN)\b|$)/i.exec(s);
  if (orig && orig[1] && hasLetter(orig[1])) s = orig[1];

  // Fields whose value is a reference or a person's name, with the label.
  s = s.replace(/\b(INDN|IND NAME|IND ID|CO ID|ORIG ID|DESC DATE|CO ENTRY DESCR|SEC|TRACE NUMBER|EED)\s*:\s*.*$/i, '');
  s = s.replace(/\b(PPD|CCD|WEB|TEL|CTX)\s+ID\s*:?\s*\S*/gi, ' ');
  s = s.replace(/\bID\s*:\s*\S+/gi, ' ');
  s = s.replace(/\b(REF|CONF|TRACE|TRANSACTION|TRANS|AUTH|TXN|APPROVAL)\s*(#|NO\.?|NUMBER|:)\s*:?\s*\S+/gi, ' ');
  s = s.replace(/\bCARD\s+ENDING\s+IN\s+(\d{4})\b/gi, 'CARD XXXX$1');

  // Processor stars: "SQ *BLUE BOTTLE" → "SQ BLUE BOTTLE", "AMAZON.COM*2K3L45" → "AMAZON.COM 2K3L45"; masks keep theirs.
  s = s.replace(/(^|\s)\*+(\d{2,6})\b/g, '$1MASK$2').replace(/\*/g, ' ').replace(/MASK(\d+)/g, '*$1').replace(/_/g, ' ');
  let ws = s.split(/\s+/).filter(Boolean);

  // Boilerplate in front, as long as something stays after it.
  for (let changed = true; changed && ws.length > 1;) {
    changed = false;
    // A leading MMDD or date ("0403 STARBUCKS", "12/03 HOME DEPOT").
    if (ws.length > 1 && (isDate(ws[0]!) || /^\d{4}$/.test(ws[0]!)) && !CHECK_WORD.test(ws[1] ?? '')) { ws = ws.slice(1); changed = true; continue; }
    if (ws.length > 1 && PROCESSOR.test(ws[0]!)) { ws = ws.slice(1); changed = true; continue; }
    for (const p of PREFIXES) {
      if (p.length >= ws.length) continue;
      if (p.every((w, i) => ws[i]!.toUpperCase() === w)) {
        const rest = ws.slice(p.length);
        if (!rest.some(hasLetter) && !CHECK_WORD.test(rest[0] ?? '')) continue;
        ws = rest;
        changed = true;
        break;
      }
    }
  }

  const transfer = TRANSFER_HEAD.test(ws.join(' ')) || /^(ZELLE|VENMO|PAYPAL)\b/i.test(ws[0] ?? '')
    && ws.some((w) => /^(TO|FROM)$/i.test(w));
  const check = CHECK_WORD.test(ws[0] ?? '');
  if (check) ws[0] = 'CHECK';
  /** Something card-style was removed (a store number, card number or mask, date or time): see AMBIGUOUS_STATES. */
  let cardLike = false;

  // Noise anywhere: dates, phones, references, store numbers, web paths, SEC codes.
  const out: string[] = [];
  for (let i = 0; i < ws.length; i++) {
    const t = ws[i]!;
    const prev = out[out.length - 1] ?? '';
    if (check && i <= 2 && /^#?\d{1,10}$/.test(t)) { out.push(t.replace(/^#/, '')); continue; }
    if (check && t === '#') continue;
    if (isMask(t) || /^X{2,}$/i.test(t)) {
      // A transfer keeps the account's last digits: "Transfer to Card x1234".
      if (transfer) { const d = t.replace(/\D/g, ''); if (d.length >= 2) out.push(`x${d.slice(-4)}`); }
      cardLike = true;
      continue;
    }
    if (/^x\d{2,4}$/.test(t) && transfer) { out.push(t); continue; }
    // A transfer keeps the account's short number too ("Transfer to Chk 4321").
    if (transfer && /^\d{2,4}$/.test(t)) { out.push(t); continue; }
    if (isDate(t) || isPhone(t) || isStoreNo(t) || isTime(t)) { cardLike = true; continue; }
    // "CARD 1234" on a purchase line is the card, not the merchant.
    if (!transfer && /^CARD$/i.test(t) && /^#?\d{4}$/.test(ws[i + 1] ?? '')) { i++; cardLike = true; continue; }
    if (REF_LABELS.has(t.toUpperCase().replace(/:$/, '')) && i + 1 < ws.length && /\d/.test(ws[i + 1]!)) { i++; continue; }
    if (/^(REF|CONF|TRACE|TRN|TXN|AUTH|SEQ)[#:]?\d/i.test(t)) continue;
    if (ACH_SEC.has(t.toUpperCase()) && out.length > 0 && i === ws.length - 1) continue;
    if (isRefCode(t)) continue;
    // Store and street numbers ("HOME DEPOT 4521", "H&R BLOCK 0213 KANSAS CITY").
    if (/^\d{3,4}$/.test(t)) { cardLike = true; continue; }
    if (/^(STORE|STR|STE|UNIT)$/i.test(t) && /^#?\d+$/.test(ws[i + 1] ?? '')) { i++; cardLike = true; continue; }
    if (isUrlish(t) && out.some(isNameWord)) continue;
    // "TRADER JOE S" → "TRADER JOE'S".
    if (/^S$/i.test(t) && prev && /^\p{L}+$/u.test(prev)) { out[out.length - 1] = `${prev}'${t}`; continue; }
    const d = stripDomain(t);
    if (!d) continue;
    out.push(d.replace(/[,;:]+$/, ''));
  }
  ws = out.filter(Boolean);

  // Trailing country, state and (when two name words stay) city.
  if (!transfer && !check) {
    if (ws.length > 1 && /^(US|USA)$/.test(ws[ws.length - 1]!) && nameWords(ws.slice(0, -1)) >= 1) ws = ws.slice(0, -1);
    const last = ws[ws.length - 1] ?? '';
    const state = STATES.has(last) || (cardLike && AMBIGUOUS_STATES.has(last));
    if (ws.length > 1 && state && nameWords(ws.slice(0, -1)) >= 1) {
      ws = ws.slice(0, -1);
      // The city: its last word, and up to two words before it that start
      // city names ("SAN JOSE", "SALT LAKE CTY"). Never below two name words.
      let cut = 1;
      while (cut < 3 && ws.length > cut + 1 && CITY_HEAD.has(ws[ws.length - cut - 1]!.toUpperCase())) cut++;
      if (ws.length > cut && /^[A-Z.'-]+$/.test(ws[ws.length - 1]!) && nameWords(ws.slice(0, -cut)) >= 2) ws = ws.slice(0, -cut);
    }
    // Trailing transaction words: only after a name word ("COMCAST PAYMENT" → "COMCAST"); two name words stay when there were two.
    while (ws.length > 1 && TRAILING_TXN.has(lettersOf(ws[ws.length - 1]!)) && nameWords(ws.slice(0, -1)) >= 1) ws = ws.slice(0, -1);
    while (ws.length > 1 && /^(BILL|BILLPAY|BILL PAY)$/i.test(ws[ws.length - 1]!) && nameWords(ws.slice(0, -1)) >= 2) ws = ws.slice(0, -1);
  }

  // Repeated or cut-off names: "TAXSPEAKER TAXSPEAKE" → "TAXSPEAKER".
  const deduped: string[] = [];
  for (const w of ws) {
    const prev = deduped[deduped.length - 1];
    const a = (prev ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const b = w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (prev && a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) {
      if (b.length > a.length) deduped[deduped.length - 1] = w;
      continue;
    }
    deduped.push(w);
  }
  ws = deduped.map((w) => w.replace(/^[-–,.;:/]+|[-–,;:/]+$/g, '')).filter(Boolean);

  // Nothing left, or one bank word alone ("Deposit", "Online", a bare "Check"): no name.
  // Several bank words keep their phrase ("Mobile Deposit", "Credit Card Payment").
  if (ws.length === 0) return null;
  if (ws.length === 1 && isGeneric(ws[0]!)) return null;

  const name = ws.map((w, i) => titleWord(w, i === 0)).join(' ').replace(/\s+/g, ' ').trim();
  return name.length > 0 ? name.slice(0, 255) : null;
}
