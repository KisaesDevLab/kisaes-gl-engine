// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// JSON rewrites for the account merge (account-merge-v1, U-31). Pure
// functions over parsed JSON: account-merge.service.ts reads each row that
// names the source under a row lock, rewrites it here and writes it back.
// `src` and `tgt` are lower-case uuids; ids in the JSON match in any case.

type Json = unknown;

const same = (a: unknown, id: string) => typeof a === 'string' && a.toLowerCase() === id;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The key of `obj` that is `id` in any case, if any. */
function keyOf(obj: Record<string, unknown>, id: string): string | undefined {
  return Object.keys(obj).find((k) => k.toLowerCase() === id);
}

/**
 * Every occurrence of the source id becomes the target id:
 * - a string value naming the source (alone or inside a longer string);
 * - an object key naming the source: renamed to the target, or dropped when
 *   the object already has a target key (the target's entry wins);
 * - an array of strings that ends up holding the target twice keeps one.
 * Returns the same reference when nothing changed.
 */
export function rewriteJson(value: Json, src: string, tgt: string): Json {
  const all = new RegExp(escapeRe(src), 'gi');
  const any = new RegExp(escapeRe(src), 'i');
  const walk = (v: Json): Json => {
    if (typeof v === 'string') return any.test(v) ? v.replace(all, tgt) : v;
    if (Array.isArray(v)) {
      let changed = false;
      const out: Json[] = [];
      for (const x of v) {
        const y = walk(x);
        if (y !== x) changed = true;
        out.push(y);
      }
      if (!changed) return v;
      // A list of ids that named both accounts names the target once.
      const seen = new Set<string>();
      return out.filter((x) => {
        if (typeof x !== 'string' || x.toLowerCase() !== tgt) return true;
        if (seen.has(tgt)) return false;
        seen.add(tgt);
        return true;
      });
    }
    if (v !== null && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      let changed = false;
      const out: Record<string, unknown> = {};
      const srcKey = keyOf(obj, src);
      const tgtKey = keyOf(obj, tgt);
      for (const [k, x] of Object.entries(obj)) {
        if (k === srcKey) {
          changed = true;
          if (tgtKey !== undefined) continue; // the target's entry wins
          out[tgt] = walk(x);
          continue;
        }
        const y = walk(x);
        if (y !== x) changed = true;
        out[k] = y;
      }
      return changed ? out : v;
    }
    return v;
  };
  return walk(value);
}

/**
 * companies.check_settings (checkSettingsSchema): nextCheckNumbers and
 * layouts are keyed by bank account id.
 * - nextCheckNumbers: the target keeps the higher of the two next numbers, so
 *   no number already used in either register is printed again;
 * - layouts: the target's layout wins; the source's moves when the target has none;
 * - anything else naming the source (defaultBankAccountId) as rewriteJson.
 */
export function mergeCheckSettings(value: Json, src: string, tgt: string): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return rewriteJson(value, src, tgt);
  const cs = { ...(value as Record<string, unknown>) };
  let changed = false;
  const numbers = cs['nextCheckNumbers'];
  if (numbers && typeof numbers === 'object' && !Array.isArray(numbers)) {
    const n = { ...(numbers as Record<string, unknown>) };
    const sk = keyOf(n, src);
    if (sk !== undefined) {
      const tk = keyOf(n, tgt);
      const sv = n[sk];
      delete n[sk];
      if (tk === undefined) n[tgt] = sv;
      else if (typeof sv === 'number' && typeof n[tk] === 'number') n[tk] = Math.max(n[tk] as number, sv);
      else if (typeof n[tk] !== 'number') n[tk] = sv;
      cs['nextCheckNumbers'] = n;
      changed = true;
    }
  }
  const layouts = cs['layouts'];
  if (layouts && typeof layouts === 'object' && !Array.isArray(layouts)) {
    const l = { ...(layouts as Record<string, unknown>) };
    const sk = keyOf(l, src);
    if (sk !== undefined) {
      const tk = keyOf(l, tgt);
      const sv = l[sk];
      delete l[sk];
      if (tk === undefined || l[tk] === null) {
        if (tk !== undefined) delete l[tk];
        l[tgt] = sv;
      }
      cs['layouts'] = l;
      changed = true;
    }
  }
  const rest = rewriteJson(cs, src, tgt);
  return rest !== cs || changed ? rest : value;
}

const REF_ARRAYS = ['refs', 'accountRefs'];

/** Every accountId of the layout's account refs, lower case. */
function placedIds(v: Json, out: Set<string>): Set<string> {
  if (Array.isArray(v)) for (const x of v) placedIds(x, out);
  else if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (REF_ARRAYS.includes(k) && Array.isArray(x)) {
        for (const r of x) {
          const id = (r as { accountId?: unknown } | null)?.accountId;
          if (typeof id === 'string') out.add(id.toLowerCase());
        }
      }
      placedIds(x, out);
    }
  }
  return out;
}

/**
 * A client statement layout (fs_company_layouts.layout_json, fsClientLayoutSchema):
 * account refs are `refs` of account nodes and `accountRefs` of leadsheet schedule
 * lines, each {accountId} or {systemTag}; equity.columnCaptions is keyed by account id
 * (the target's caption wins).
 * - The layout does not place the target: each source ref becomes the target.
 * - It places the target already: source refs are dropped (the target's line
 *   carries the moved amounts; replacing would place the target twice,
 *   TB_FS_DOUBLE_COUNTED). A ref list the drop would empty keeps its source
 *   ref (min 1; the merged account is empty, so the line shows zero) and is
 *   counted in `kept`.
 */
export function rewriteFsLayout(value: Json, src: string, tgt: string): { value: Json; changed: boolean; kept: number } {
  const targetPlaced = placedIds(value, new Set()).has(tgt);
  let changed = false;
  let kept = 0;
  const walk = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object') return v;
    const obj = v as Record<string, unknown>;
    const srcKey = keyOf(obj, src);
    const tgtKey = keyOf(obj, tgt);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(obj)) {
      // Keyed by account id (equity.columnCaptions): the target's entry wins, else the source's moves.
      if (k === srcKey) {
        changed = true;
        if (tgtKey === undefined) out[tgt] = walk(x);
        continue;
      }
      if (REF_ARRAYS.includes(k) && Array.isArray(x)) {
        const isSrc = (r: unknown) => same((r as { accountId?: unknown } | null)?.accountId, src);
        if (!x.some(isSrc)) { out[k] = walk(x); continue; }
        if (targetPlaced) {
          const left = x.filter((r) => !isSrc(r));
          if (left.length === 0) { kept++; out[k] = x; continue; }
          out[k] = left;
        } else {
          let seen = false;
          out[k] = x.flatMap((r) => {
            const isT = isSrc(r) || same((r as { accountId?: unknown } | null)?.accountId, tgt);
            if (!isT) return [r];
            if (seen) return [];
            seen = true;
            return [{ ...(r as Record<string, unknown>), accountId: tgt }];
          });
        }
        changed = true;
        continue;
      }
      out[k] = walk(x);
    }
    return out;
  };
  const next = walk(value);
  return changed ? { value: next, changed, kept } : { value, changed: false, kept };
}
