// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Request codes and reset codes (portal-reset-v1): the shared vectors
// (__fixtures__/portal-reset, the same files the signer's own tests use), the
// request code maker, and the key list this build ships.

import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { newRequestCode, parseRequestCode, publicKeyOf, verifyResetCode } from './portal-reset-code.js';
import { PORTAL_RESET_KEYS } from './portal-reset-keys.js';

interface Vector {
  description: string;
  kind: string;
  trusted_keys?: Record<string, string>;
  input: { typed?: string; code?: string; firm_id?: string; request_code?: string };
  expected: Record<string, unknown>;
}

const DIR = new URL('./__fixtures__/portal-reset/', import.meta.url);
const vectors = readdirSync(DIR).filter((f) => f.endsWith('.json'))
  .map((name) => ({ name, v: JSON.parse(readFileSync(new URL(name, DIR), 'utf8')) as Vector }));

describe('shared vectors', () => {
  it('all 38 are here', () => {
    expect(vectors).toHaveLength(38);
  });

  it.each(vectors)('$name', ({ v }) => {
    if (v.kind === 'request_code') {
      expect({ code: parseRequestCode(v.input.typed!) }).toEqual(v.expected);
    } else if (v.kind === 'reset_code') {
      const keys = Object.entries(v.trusted_keys!).map(([kid, publicKey]) => ({ kid, publicKey }));
      expect(verifyResetCode(v.input.code!, { keys, firmId: v.input.firm_id!, requestCode: v.input.request_code! })).toEqual(v.expected);
    } else {
      throw new Error(`unknown vector kind ${v.kind}`);
    }
  });
});

describe('request codes', () => {
  it('are canonical, different every time, and read back however they are typed', () => {
    const made = new Set(Array.from({ length: 200 }, newRequestCode));
    expect(made.size).toBe(200);
    for (const code of made) {
      expect(code).toMatch(/^RQ(-[A-HJ-NP-Z2-9]{5}){5}$/);
      expect(parseRequestCode(code)).toBe(code);
      expect(parseRequestCode(` ${code.toLowerCase().replace(/-/g, ' ')}\n`)).toBe(code);
    }
  });
});

describe('the shipped key list', () => {
  // The two public keys the vectors are signed with. Their private halves are test material, so no build may trust them.
  const TEST_KEYS = ['TidtxsyXHGUirkj2GwCDsk48ynTZgjuPkmmcDCIvN9c', 'XT_x2TZPHHyGHZcN_c7GotgP0Bj1XkP4mjlqA_0M_pM'];

  it('holds no test key and only well-formed keys', () => {
    const inVectors = new Set(vectors.flatMap(({ v }) => Object.values(v.trusted_keys ?? {})));
    expect([...inVectors].sort()).toEqual([...TEST_KEYS].sort());
    const bytes = (k: string) => Buffer.from(k, 'base64url').toString('hex');
    for (const key of PORTAL_RESET_KEYS) {
      expect(TEST_KEYS.map(bytes)).not.toContain(bytes(key.publicKey));
      expect(publicKeyOf(key).asymmetricKeyType).toBe('ed25519');
      // The name of a key used only for reset codes: r, the year, one or two letters.
      expect(key.kid).toMatch(/^r\d{4}[a-z]{1,2}$/);
    }
    expect(new Set(PORTAL_RESET_KEYS.map((k) => k.kid)).size).toBe(PORTAL_RESET_KEYS.length);
    expect(Object.isFrozen(PORTAL_RESET_KEYS)).toBe(true);
  });

  it('is a constant: its module reads nothing', () => {
    const source = readFileSync(new URL('./portal-reset-keys.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    expect(source).not.toMatch(/import|require|process|\blet\b|\bfunction\b|=>/);
  });

  it('a malformed key throws rather than being skipped', () => {
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const x = publicKey.export({ format: 'jwk' }).x!;
    expect(() => publicKeyOf({ kid: 'ok', publicKey: x })).not.toThrow();
    expect(() => publicKeyOf({ kid: 'a.b', publicKey: x })).toThrow();
    expect(() => publicKeyOf({ kid: 'ok', publicKey: x.slice(1) })).toThrow();
  });
});
