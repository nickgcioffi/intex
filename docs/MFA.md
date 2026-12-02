# INTEX multi-factor authentication

Login uses three routes in `index.js`. The username and bcrypt password check
at `/login` starts a five-minute MFA challenge. On first sign-in, `/mfa` shows
a QR code and manual key for a time-based account in Google Authenticator or
another standard authenticator. The app uses six digits, SHA-1, and 30-second
steps through otplib 13.6.0. After verifying the first code, it shows eight
recovery codes once and links to `/dashboard`. Later sign-ins redirect there
directly after a valid authenticator or unused recovery code.

## Database and environment

Review [the proposed migration](../sql/intex_mfa_migration.sql) before applying
it. The checked-in base schema defines `users` and `roles` but omits
`users.username`. The existing INTEX database shown in pgAdmin already has
that column. The migration keeps it if present, requires usernames to be unique,
and adds one MFA row per user. Check for duplicate usernames first. Give any
staff accounts without a username a unique one before they log in.

Set `DATABASE_URL` or the existing `DB_*` settings in the environment. Local
settings can go in `.env` or `local.env` at the project root. Set
`MFA_ENCRYPTION_KEY` to a persistent 32-byte key encoded as 64 hex characters.
Generate it with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
Keep this key separate from `SESSION_SECRET`, back it up securely, and use the
same key on all instances. Losing or replacing it without re-encrypting data
makes enrolled authenticator secrets unreadable. Administrators can use **Staff accounts → Reset MFA** to remove an enrollment and its recovery codes. This revokes the existing authenticated session and prompts enrollment on the next sign-in. The app has no key rotation UI.

Production requires a session secret, HTTPS, and the existing PostgreSQL
session table. Configure the trusted reverse proxy count if TLS terminates at
a proxy. Run the separately maintained `sql/intex_session_schema.sql` first if
the session table does not exist. Public pages and the release health check
can start without authentication configuration. The app does not apply SQL at
startup.

## Security decisions

- **Change password** sends a 15-minute reset link to the signed-in user's account email through Resend. A new password invalidates existing sessions and reset links. The user's MFA enrollment and recovery codes stay in place.
- Before deploying **Forgot password**, apply [`sql/intex_password_reset_requests.sql`](../sql/intex_password_reset_requests.sql). The nullable `users.password_reset_requested_at` column records one pending request per account. The sign-in page queues the request. On **Staff accounts**, an admin can send the reset link to the saved email address. The request clears when Resend accepts the message or the user successfully changes their password.
- Password success regenerates the session and creates a pending challenge.
  Only successful MFA regenerates it again and sets the authenticated user ID
  and MFA marker. Protected dashboard requests reload the account and role.
  The staff dashboard allows active `admin` and `staff` users.
- AES-256-GCM uses a fresh random IV and binds each secret to its user ID.
  The server stores encrypted pending secrets in sessions and encrypted
  enrolled secrets in PostgreSQL. It decrypts only for QR rendering or
  verification. MFA responses use `Cache-Control: no-store`.
- Verification accepts the current TOTP step and one previous step. The
  database records the actual accepted step, including the enrollment step.
  A transaction locks the user row while it checks and updates the step or
  consumes a recovery hash, so simultaneous requests cannot reuse a code.
- Recovery codes each contain 128 bits of randomness and are stored as SHA-256
  hashes. Recovery uses the same attempt limit as TOTP and requires a password
  challenge. A recovery code is consumed in the same transaction that accepts it.
- Five failures per account in a 15-minute window block further attempts until
  that window expires. This counter lives in PostgreSQL and carries across
  sessions. IP limits add a per-process limit on password and MFA submissions.
  Forms use session-bound CSRF tokens and the session cookie is HTTP-only.
- Keep server time synchronized. If enrollment succeeds but the response is
  lost, the authenticator is already enrolled. Its next code still works.

The HTTP tests use real bcrypt, otplib, QR rendering and sessions with a
database fixture. Validate the migration and database locking in a reviewed
PostgreSQL environment before enabling MFA there.

References [otplib security guide](https://otplib.yeojz.dev/guide/security)
and [Google Authenticator](https://support.google.com/accounts/answer/1066447).
