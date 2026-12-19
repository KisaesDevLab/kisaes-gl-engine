## Security & Authentication

### Two-Factor Authentication (2FA)
Vibe MyBooks supports multiple 2FA methods, configured under **Settings → Security →**:

- **TOTP** — use an authenticator app (Google Authenticator, Authy, etc.) to generate
  time-based codes. This is the most common and recommended method.
- **Email** — receive a 6-digit code at your account email address.
- **SMS** — receive a 6-digit code via text message (must be enabled by the administrator
  under **Admin → System Settings →**).

When enabling 2FA for the first time, you'll be given **recovery codes** — 8–10 single-use
backup codes in XXXX-XXXX format. Store them somewhere safe (you can copy or download them
as a text file). If you lose your authenticator, these codes are the only way in. The system
warns you when fewer than 3 remain. You can regenerate codes under **Settings → Security →**,
but this invalidates all previous codes and requires your password.

**Trusted Devices:** After entering your 2FA code you can optionally check "Trust this
device for 30 days" to skip 2FA on that browser. This trust is per-device only.

### Passkeys (Passwordless Login)
Passkeys let you sign in with your fingerprint, face recognition, or a hardware security key
(YubiKey, etc.) instead of typing a password. To set up a passkey:

1. Go to **Settings → Security →** and find the Passkeys section.
2. Click **Register Passkey** and follow your browser's prompt.
3. Give it a name (e.g., "MacBook Touch ID" or "YubiKey 5").

Each passkey shows its creation date and last use. You can rename or remove passkeys at
any time. Your biometric data never leaves your device — Vibe MyBooks only stores a
cryptographic public key.

### Magic Links
Magic links let you sign in via an email link instead of a password. To enable:

1. Go to **Settings → Security →** and look for Login Methods.
2. Toggle **Magic Link Login** on. Note: you must already have TOTP or SMS 2FA configured.

When you click the magic link in your email, you'll still need to complete 2FA verification
for security.

### Team & User Management
Company owners can invite other users under **Settings → Team →**. Invited users receive
an email with a link to set up their account. Each user can have different roles and access
levels per company. Use **Admin → All Users →** (admin only) to manage users across the
entire system.

If a team member forgets their password, the owner can click **Reset** on their row on
the Team page to email them a password-reset link (valid 1 hour). Admins have the same
option in the Reset Password dialog on **Admin → All Users →** ("Send reset email"),
alongside the ability to set a password directly.

### Inviting Your Accountant (linking books to a firm)
A company owner can link their books to an accounting firm from **Settings → Team →** using
the **Your accountant** card → **Invite accountant**. Enter the accountant's email; they
receive an email with an **Accept invitation** link and an **8-character code** (valid 14
days). The accountant accepts by clicking the link or entering the code under
**Firm → Join a client**. Accepting assigns the company to the accountant's firm (replacing
any previous firm), gives the accepting staff member Accountant access, and gives that firm's
admins access automatically; the owner gets a confirmation email. The card lists every
invitation with its status; **Resend** rotates the link and code, **Revoke** cancels a
pending one. The accountant must already have a MyBooks account that is a member of a firm —
otherwise they see "Firm membership required" and a firm admin has to add them under
**Firm → Staff** first. "Wrong account" means they signed in with a different address than
the one invited.

### Firms, firm roles, and automatic firm-admin access
Practice staff belong to a **firm**; firm membership is separate from per-company roles.
Firm roles: **firm_admin** (manages staff, staff access to clients, client assignments,
firm settings, firm-wide rules), **firm_staff** (works assigned clients, authors firm-scoped
rules, sees the roster and managed-client list), **firm_readonly** (observes firm rules only;
cannot list the roster or managed clients). Every active firm_admin automatically holds
Accountant access on every company the firm manages, including ones added later; other staff
are granted per client from **Firm → Staff → Tenant access** (unchecking revokes until
re-granted). New client companies created via **New Company (no owner)** are assigned to the
creator's firm. Self-hosted installs start with one system-managed **Default Practice** firm
that self-registered companies join automatically; only a super admin can manage it, create
more firms (**Admin → Firms →**), or change which firm manages a company (tenant detail page).

### Firm member access rights (capabilities)
A firm admin can give any firm_admin or firm_staff member extra rights from **Firm → Staff →
Access rights** (super admins from **Admin → Firms → Members**, the only way for Default
Practice). Three groups: **Client settings** — on client companies the member already has access
to, act as the owner for *Team management* (invite/edit/unlock/deactivate users, permission
templates, owner role changes), *Integrations & payments* (Stripe, AI processing consent,
"Invite my accountant"), *Check signatures*, *Screen share admin*. **Administration** — a
delegated slice of Admin limited to the firm's own clients: *Tenant operations* (Admin →
Tenants: feature flags, enable/disable, managing firm, CoA template, retained earnings,
system accounts, create client) and *User support* (Admin → Users: create, unlock, send
password reset, activate/deactivate, role, tenant/company access). Never delegable: deleting
data, impersonation, typed password resets, system configuration (SMTP/AI/MCP/2FA/backup/
Plaid), installation security, super-admin changes. **Tax Estimator** — *Tax Estimator: view
taxpayers* (Q54): see taxpayers with no "Who can see this taxpayer" list (plus the firm's
linked-clients rule); without it staff see only taxpayers whose list names them and unlinked
ones they created — client access alone never shows a taxpayer; OFF by default. Defaults: new
firm_admins get every right, firm_staff none, firm_readonly only the Tax Estimator view right; existing firm_admins at upgrade
started with none. A member shows "Using role defaults" or "Customized"; "Reset to role
defaults" restores the role set, and changing a member's firm role resets their rights.
Delegated admin pages use the same session expiry as super admins (re-sign-in after the
idle/absolute limits). API keys never inherit a member's rights.

### Changing Your Own Password
Any signed-in user can change their password under **Settings → Security →** in the
**Password** card: enter the current password and a new one (at least 12 characters).
Changing it signs you out on every other device; the browser you changed it from stays
signed in. Passwords found in known data breaches are rejected.

### Changing a Team Member's Role
Owners can change a member's role (including removing a read-only designation): on
**Settings → Team →**, click **Edit** on the user's row and pick the new role (Owner,
Accountant, Bookkeeper, or Read-only). You cannot change your own role, and the last
owner cannot be demoted — a company always keeps at least one owner. Role changes take
effect within about 15 minutes. External (client) users don't use the role selector —
manage their access with the **Permissions** button instead.

### Per-Member Permissions
Owners can fine-tune what each **bookkeeper** can see and do under
**Settings → Team →**. Access is set per feature (Invoices, Bills, Banking, Reports,
Chart of Accounts, etc.) at one of three levels: **none** (hidden), **view**
(read-only), or **full** (read and write).

- Only the bookkeeper role is customizable. Owners and accountants always have full
  access; read-only users always have view access everywhere.
- A bookkeeper with no custom permissions keeps full access, so existing team members
  are unaffected until you restrict them.
- **Permission Templates** (button at the top of the Team page) define reusable
  permission sets — e.g., an "AR Clerk" template with full access to Invoices and
  Receive Payment and view access elsewhere. Assign a template to a bookkeeper, then
  optionally override individual features via the **Permissions** action on their row.
- Permissions are enforced by the server on every feature, not just hidden from the
  menu — restricted screens and API calls are blocked.

### Company Access Control
For tenants with multiple companies, administrators can limit which companies an
accountant or bookkeeper can see. Under **Admin → All Users →**, the **Company Access**
action lists every company with a Has Access / Excluded toggle. Excluded companies
disappear from that user's company switcher and cannot be opened.

### Live Help (screen sharing with your firm)
A user of a company that has an accounting firm can click **Get help** in the header
during the firm's help hours. The firm's admins and staff see the request under
**Firm → Help** (with a badge and a browser notification) and one of them joins; they may
invite one colleague, and the user's banner always names who is viewing and has **Stop**.
Clicking Get help is the consent: there is no code to read out and no approve prompt.
Staff see only the MyBooks tab, read-only, and can point at things; they cannot click or
type. All typed input, SSN/EIN/routing/card numbers, masked cells and labels are hidden in
the user's browser before anything is sent; password, security and API-key screens are
blocked. If no one joins within 10 minutes the user sees the firm's phone and email and can
leave a callback note. A firm admin turns Help on and sets the hours, closed dates and
contact under Firm → Help → Settings. A company with no firm has no screen sharing.
Company owners can turn Get help off for the company or for one user under Settings →
Screen Sharing, which also lists past sessions; a super admin can end every session at once
with the kill switch there. Nothing is recorded; the firm's Help log is kept for one year.

### Account lockout — how a locked user gets back in
After too many failed sign-ins an account locks and the login page says to contact your
administrator. **Lockouts never expire on their own** — waiting does not help, by design
(an automatic release would just give a password guesser another window).

To release one:
- **Settings → Team** — a locked member shows a red **Locked** badge; an owner clicks
  **Unlock** on that row. This is tenant-scoped: owners can only unlock their own team.
- **Admin → Users** (super-admin) — locked rows show a red padlock button that unlocks
  after a confirmation.

Unlocking clears the failed-attempt counter and is written to the audit log
(`user_login_unlocked`). It does not change the password — pair it with **Reset** if the
user has forgotten theirs.

### Password requirements
Account passwords must be **at least 12 characters** (maximum 128). This is one policy
shared by every screen that sets a password: registration, forgot-password reset,
change-password in Settings, admin-created users, admin password resets, and the client
portal. Passwords are also checked against known-breach lists, so a long but widely
leaked password is refused.

Raising the minimum does not lock anyone out — existing shorter passwords keep working at
sign-in until their owner next changes one.
