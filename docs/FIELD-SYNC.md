# Field synchronization

## Deployment

Apply [the field sync migration](../sql/intex_field_sync_migration.sql) once, with database-owner approval, before releasing the application. It adds a unique client UUID, immutable login account ID and submission digest to `field_entries`, and a bounded private `bytea` column to `media`. Existing entries can keep these fields null. The existing bigint identity keys and `field_entry_photos` relationship continue to identify entries and attachments. Application startup does not run SQL.

Apply [the field photo consent migration](../sql/intex_field_photo_consent.sql) if the staff roster workflow is missing. Apply [the photo intake consent migration](../sql/intex_field_photo_intake_consent.sql) before deploying the per-photo choices. Legacy uploads show an unspecified intake status. Existing offline drafts and in-flight retries can still sync using their original consent data.

Field authors and reviewers need an active MFA login in `users` and an active domain profile in `staff` with the same username. Field entry and media foreign keys reference `staff.username`. On the staff dashboard, admins can open **Staff accounts** to create a login and profile together or add a profile to an existing active login. The creation form lists the roles configured in the database. The application uses the login account’s current role for access. Keep usernames tied to their original staff identities.

For a new login, the app generates a password and uses `RESEND_API_KEY` to email the username and password from `admin@solomonrc.org`. The sender domain must be verified in Resend. The app commits the new records after Resend accepts the email. The new user sets up MFA at first sign-in.

The inspected schema has role-wide field access and no project assignment table. Authorized field roles receive project and business IDs and names. If assignments are introduced, apply the same assignment filter to both the catalog query and the submission lookup.

## Field use

1. Sign in, complete MFA and set an offline passphrase in the field menu. Wait for “References updated” before taking the device offline.
2. Select a reference and save a visit or report. A draft can have an empty reference or date. For each attached photo, select **Adult consent** when permission was obtained from the adults shown, **Guardian approval required** when anyone needs guardian authorization, or **Consent pending** when permission still needs to be recorded or confirmed.
3. Open Sync Status and unlock. Sync runs on unlock and reconnect while the page is visible. “Sync now” retries failed entries and refreshes the reference list. Sign in to the same account again if prompted.
4. A synchronized entry shows its server receipt. “Remove local copy” removes its encrypted draft and photos from that device. If versions conflict, compare them and accept the saved version or leave the conflict open for staff follow-up. Accepting keeps the local version available for comparison.
5. Staff review pending entries at `/admin/field-review`. **Approve for internal use** keeps the results private. **Approve for publication** confirms that staff have permission to share the results and makes the entry eligible for public display when public field results are enabled. Each photo stays private until a publisher records dated permission for every person shown in `/admin/photo-consent`, verifies the roster, and publishes the photo. A guardian-marked photo needs a guardian entry on its verified roster. Recording a withdrawal revokes public access to the entire photo.

## Persistence and limits

Each draft gets a UUID when first saved. Add up to three photos through consecutive captures or a single selection. The browser opens JPEG, PNG, WebP, and HEIC/HEIF when its decoder supports them. It applies image orientation, re-encodes the pixels as JPEG without copying source metadata, and checks the actual encoded size before saving the draft. Separate field-entry coordinates are preserved. Images larger than 32 MiB or 64 megapixels are rejected.

An authenticated PUT submits its validated fields and up to three JPEGs in one PostgreSQL transaction. Each JPEG is at most 192 KiB and 1,600 pixels on its longest side. The client sends one entry at a time. If any photo fails, all writes for that entry roll back. If the response is lost, replaying identical content returns the original receipt. Different content under the same UUID produces a conflict.

The device caches public application shells. Account-bound AES-GCM encryption covers reference lists, drafts, photo bytes, errors and receipts in IndexedDB. CSRF tokens are fetched into memory. The browser manages the existing HTTP-only session cookie. Hiding the app or leaving a field page locks the vault and aborts client requests. A request already accepted by the server can finish, and the next retry reconciles it.

Offline devices cannot receive immediate revocations. Someone who knows the vault passphrase can read previously downloaded data until local storage is removed. Device/browser storage eviction or a forgotten passphrase can make unsynced drafts unrecoverable. Plaintext is present in memory while the vault is unlocked. PostgreSQL photo bytes are readable by privileged database operators and covered by the database’s storage and backup controls.

## Verification

Run `npm test` for the repository suite. Run the browser and PostgreSQL integration harness from the repository root with `PG_BIN` pointing to a PostgreSQL server binary directory and `PLAYWRIGHT_MODULE` pointing to an installed Playwright Core module with its Chromium browser available.

```sh
PG_BIN=/path/to/postgres/bin PLAYWRIGHT_MODULE=/path/to/playwright-core node test/field-sync.e2e.mjs
```

The harness starts a new PostgreSQL cluster on a private Unix socket and Express on loopback. It creates fictional accounts, exercises password and MFA login, restarts a persistent browser profile while offline, and verifies receipts, media, rollback, retries, reauthentication, validation, conflicts, account isolation and administrative review. It accepts no shared-database connection settings.
