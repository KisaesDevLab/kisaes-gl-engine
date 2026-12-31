// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Request codes and reset codes (portal-reset-v1). Pure functions, no state.
 *
 * Request code, made here and typed into the firm's page:
 *   RQ-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx
 *   20 random characters (100 bits), then 5 check characters taken from
 *   SHA-256("VMFC1 request " + the 20 characters).
 *
 * Reset code, signed for one firm and one request:
 *   VMFC1.<kid>.<Ed25519 signature, 86 base64url characters>
 *   signed text: "VMFC1.<kid>.<firm id>.<request code>"
 * The firm id and the request are not in the code: the verifier uses the ones
 * it holds. The code has no date; whether the request is still open is the
 * caller's question.
 */

import crypto from 'node:crypto';
import type { PortalResetKey } from './portal-reset-keys.js';

const PREFIX = 'VMFC1.';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 characters: no I, O, 0, 1
const RANDOM_CHARS = 20;
const CHECK_CHARS = 5;
const SIGNATURE_CHARS = 86; // 64 bytes

const TYPED_REQUEST = /^[A-Za-z0-9 \t\r\n-]{1,100}$/;
const REQUEST_BODY = /^RQ[A-HJ-NP-Z2-9]{25}$/;
const KID = /^[A-Za-z0-9_-]{1,64}$/;
/** No dot, so the signed text splits one way only. */
export const FIRM_ID_PATTERN = /^firm_[0-9A-Z]{26}$/;

/** The order L of the Ed25519 base point, little-endian as S is in a signature. */
const L = Buffer.from('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010', 'hex');

export type ResetCodeReason = 'bad_prefix' | 'bad_format' | 'bad_base64' | 'unknown_kid' | 'bad_signature';
export type ResetCodeResult = { ok: true; kid: string } | { ok: false; reason: ResetCodeReason };

function withCheckCharacters(random: string): string {
  const digest = crypto.createHash('sha256').update(`VMFC1 request ${random}`, 'ascii').digest();
  let all = random;
  for (let i = 0; i < CHECK_CHARS; i++) all += ALPHABET[digest[i]! & 31];
  return `RQ-${all.match(/.{5}/g)!.join('-')}`;
}

/** A new request code in its canonical form. */
export function newRequestCode(): string {
  let random = '';
  // 256 is a multiple of 32, so the low five bits are unbiased.
  for (const byte of crypto.randomBytes(RANDOM_CHARS)) random += ALPHABET[byte & 31];
  return withCheckCharacters(random);
}

/** The canonical form of a typed request code (any case, spaces and hyphens anywhere), or null. */
export function parseRequestCode(typed: string): string | null {
  if (!TYPED_REQUEST.test(typed)) return null;
  const body = typed.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (!REQUEST_BODY.test(body)) return null;
  const code = withCheckCharacters(body.slice(2, 2 + RANDOM_CHARS));
  return code.replace(/-/g, '') === body ? code : null;
}

/** Strict unpadded base64url: re-encoding must give the same text back (Buffer alone accepts more). */
function decodeBase64url(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

/** S < L: a signature with S + L also satisfies the curve equation, so one code would have two texts. */
function hasCanonicalS(signature: Buffer): boolean {
  for (let i = 31; i >= 0; i--) {
    const diff = signature[32 + i]! - L[i]!;
    if (diff !== 0) return diff < 0;
  }
  return false;
}

/** The key object of a trusted key; throws when the key itself is malformed. */
export function publicKeyOf(key: PortalResetKey): crypto.KeyObject {
  if (!KID.test(key.kid) || decodeBase64url(key.publicKey)?.length !== 32) throw new Error('malformed portal reset key');
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey }, format: 'jwk' });
}

/**
 * Checks a reset code against the trusted keys, the linked firm and the open
 * request (canonical form). The first failing step gives the reason.
 */
export function verifyResetCode(
  text: string,
  held: { keys: readonly PortalResetKey[]; firmId: string; requestCode: string },
): ResetCodeResult {
  const fail = (reason: ResetCodeReason): ResetCodeResult => ({ ok: false, reason });
  const code = text.replace(/^[ \t\r\n]+/, '').replace(/[ \t\r\n]+$/, '');
  if (!code.startsWith(PREFIX)) return fail('bad_prefix');
  const parts = code.slice(PREFIX.length).split('.');
  const [kid, segment] = parts;
  if (parts.length !== 2 || kid === undefined || segment === undefined) return fail('bad_format');
  if (!KID.test(kid) || segment.length !== SIGNATURE_CHARS) return fail('bad_format');
  const signature = decodeBase64url(segment);
  if (!signature) return fail('bad_base64');
  const key = held.keys.find((k) => k.kid === kid);
  if (!key) return fail('unknown_kid');
  if (!FIRM_ID_PATTERN.test(held.firmId) || parseRequestCode(held.requestCode) !== held.requestCode) return fail('bad_signature');
  const signed = Buffer.from(`${PREFIX}${kid}.${held.firmId}.${held.requestCode}`, 'ascii');
  if (signature.length !== 64 || !hasCanonicalS(signature)) return fail('bad_signature');
  return crypto.verify(null, signed, publicKeyOf(key), signature) ? { ok: true, kid } : fail('bad_signature');
}
