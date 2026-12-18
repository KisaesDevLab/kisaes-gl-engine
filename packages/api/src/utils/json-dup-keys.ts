// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * A strict JSON scanner that finds duplicate object keys (A11 security
 * review 2, SF2). `JSON.parse` keeps the last of two equal keys while other
 * readers (the desktop's review) may show the first, so a body whose keys
 * repeat at any level is refused before it can be reviewed or applied.
 *
 * Keys are compared after decoding escapes ("a" and "a" are the same
 * key, as for JSON.parse). Iterative (an explicit stack), linear in the
 * input, no regular expressions: safe on large or deeply nested bodies.
 */

export type JsonKeyScan = 'ok' | 'dup_key' | 'invalid' | 'not_object';

type Frame = { obj: true; keys: Set<string> } | { obj: false };

function isHex(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}
function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/** Scans `text` as one JSON object: 'ok', 'dup_key', 'invalid' JSON, or valid JSON that is 'not_object'. */
export function scanJsonKeys(text: string): JsonKeyScan {
  const n = text.length;
  let i = 0;

  const ws = (): void => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };

  /** At a '"': the decoded string, or null when malformed. */
  const readString = (): string | null => {
    i++;
    let out = '';
    let start = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x22) { out += text.slice(start, i); i++; return out; }
      if (c < 0x20) return null;
      if (c !== 0x5c) { i++; continue; }
      out += text.slice(start, i);
      i++;
      if (i >= n) return null;
      const e = text.charCodeAt(i);
      switch (e) {
        case 0x22: out += '"'; break;
        case 0x5c: out += '\\'; break;
        case 0x2f: out += '/'; break;
        case 0x62: out += '\b'; break;
        case 0x66: out += '\f'; break;
        case 0x6e: out += '\n'; break;
        case 0x72: out += '\r'; break;
        case 0x74: out += '\t'; break;
        case 0x75: {
          if (i + 4 >= n) return null;
          let code = 0;
          for (let k = 1; k <= 4; k++) {
            const h = text.charCodeAt(i + k);
            if (!isHex(h)) return null;
            code = code * 16 + (h <= 0x39 ? h - 0x30 : (h | 0x20) - 0x57);
          }
          out += String.fromCharCode(code);
          i += 4;
          break;
        }
        default: return null;
      }
      i++;
      start = i;
    }
    return null;
  };

  const readLiteral = (word: string): boolean => {
    if (text.startsWith(word, i)) { i += word.length; return true; }
    return false;
  };

  /** A number, true, false or null. */
  const readScalar = (): boolean => {
    const c = text.charCodeAt(i);
    if (c === 0x74) return readLiteral('true');
    if (c === 0x66) return readLiteral('false');
    if (c === 0x6e) return readLiteral('null');
    if (c === 0x2d) i++;
    if (i >= n) return false;
    if (text.charCodeAt(i) === 0x30) i++;
    else if (isDigit(text.charCodeAt(i))) { while (i < n && isDigit(text.charCodeAt(i))) i++; }
    else return false;
    if (i < n && text.charCodeAt(i) === 0x2e) {
      i++;
      if (i >= n || !isDigit(text.charCodeAt(i))) return false;
      while (i < n && isDigit(text.charCodeAt(i))) i++;
    }
    if (i < n && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
      i++;
      if (i < n && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) i++;
      if (i >= n || !isDigit(text.charCodeAt(i))) return false;
      while (i < n && isDigit(text.charCodeAt(i))) i++;
    }
    return true;
  };

  /** After '{' or ',' in an object: a key not seen before in this object, then ':'. */
  const readKey = (keys: Set<string>): JsonKeyScan => {
    ws();
    if (text.charCodeAt(i) !== 0x22) return 'invalid';
    const k = readString();
    if (k === null) return 'invalid';
    if (keys.has(k)) return 'dup_key';
    keys.add(k);
    ws();
    if (text.charCodeAt(i) !== 0x3a) return 'invalid';
    i++;
    return 'ok';
  };

  ws();
  if (text.charCodeAt(i) !== 0x7b) {
    // Valid JSON that is not an object, or not JSON at all.
    try { JSON.parse(text); return 'not_object'; } catch { return 'invalid'; }
  }

  const stack: Frame[] = [];
  let expectValue = true;
  for (;;) {
    ws();
    if (expectValue) {
      if (i >= n) return 'invalid';
      const c = text.charCodeAt(i);
      if (c === 0x7b) {
        i++;
        ws();
        if (text.charCodeAt(i) === 0x7d) { i++; expectValue = false; continue; }
        const keys = new Set<string>();
        stack.push({ obj: true, keys });
        const r = readKey(keys);
        if (r !== 'ok') return r;
        continue;
      }
      if (c === 0x5b) {
        i++;
        ws();
        if (text.charCodeAt(i) === 0x5d) { i++; expectValue = false; continue; }
        stack.push({ obj: false });
        continue;
      }
      if (c === 0x22) { if (readString() === null) return 'invalid'; }
      else if (!readScalar()) return 'invalid';
      expectValue = false;
      continue;
    }
    const top = stack[stack.length - 1];
    if (!top) return i === n ? 'ok' : 'invalid';
    const c = text.charCodeAt(i);
    if (c === 0x2c) {
      i++;
      if (top.obj) {
        const r = readKey(top.keys);
        if (r !== 'ok') return r;
      }
      expectValue = true;
      continue;
    }
    if (c === (top.obj ? 0x7d : 0x5d)) { i++; stack.pop(); continue; }
    return 'invalid';
  }
}
