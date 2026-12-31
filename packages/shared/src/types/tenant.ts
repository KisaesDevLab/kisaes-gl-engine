// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
}

// ─── Delete client completely (super admin) ─────────────────────

export interface ClientDeletionLogin {
  id: string;
  email: string;
  displayName: string | null;
  /** Can sign in after the delete. False: switched off already, or their access to the client they move to is. */
  isActive: boolean;
  /** The client this person's login moves to; null when it does not move. */
  movesTo: string | null;
}

/** GET /admin/tenants/:id/deletion-preview: what the delete would do right now. */
export interface ClientDeletionPreview {
  tenantId: string;
  tenantName: string;
  counts: { companies: number; transactions: number; contacts: number; attachments: number };
  /** People who can open nothing but this client. */
  loginsDeleted: ClientDeletionLogin[];
  /** People whose home is this client and who have another one. */
  loginsMoved: ClientDeletionLogin[];
  /** People at home elsewhere: they only lose access to this client. */
  loginsKept: ClientDeletionLogin[];
  /** Bank logins (Plaid) that stay connected, to be mapped to another client. */
  bankLoginsKept: Array<{
    id: string;
    institutionName: string | null;
    /** Another client uses it too, so its download position is not reset. */
    sharedWithAnotherClient: boolean;
    accounts: Array<{ name: string | null; mask: string | null }>;
  }>;
  /** Saved tax estimates that used this client's figures; nobody could open them without the client. */
  taxEstimatesDeleted: number;
  /** What has to be fixed first; empty when the client can be deleted. */
  blockers: Array<{ code: string; message: string }>;
}

/** DELETE /admin/tenants/:id. */
export interface ClientDeletionResult {
  tenantId: string;
  tenantName: string;
  rowsDeleted: number;
  loginsDeleted: number;
  loginsMoved: number;
  bankLoginsKept: number;
  /** Files that could not be removed yet; the hourly sweep retries them for up to 7 days. */
  filesPending: number;
  /** A cloud storage that still holds files only the client can remove (we have no id for them); null: none. */
  filesLeftIn: string | null;
}
