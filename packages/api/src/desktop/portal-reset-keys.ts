// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * Signing keys the engine trusts for reset codes (portal-reset-v1).
 *
 * This list is the only source. It is never read from a route, a database
 * row, a file or an environment variable: whoever could add a key here could
 * reset the main Admin's password. While it is empty the feature is off (the
 * capability is not advertised and every route answers 409
 * PORTAL_RESET_UNAVAILABLE).
 *
 * Every entry must be a key used only for reset codes, never a license
 * signing key: a leaked license key must not be able to reset a password.
 * Their kids are `r`, the year and one or two small letters (`r2026a`), which
 * no license key has; the key list's test refuses any other. Before adding
 * one, compare its public key with the one the signer reports at startup.
 *
 * To add a key: append `{ kid, publicKey }` with the signer's `kid` and its
 * raw 32-byte Ed25519 public key as unpadded base64url (43 characters). To replace one, ship both during
 * the change, then remove the old one in a later release. The private key
 * never comes near this repository.
 *
 * Tests replace this module with vi.doMock; there is no setter.
 */

export interface PortalResetKey {
  readonly kid: string;
  /** Raw 32-byte Ed25519 public key, unpadded base64url. */
  readonly publicKey: string;
}

export const PORTAL_RESET_KEYS: readonly PortalResetKey[] = Object.freeze([]);
