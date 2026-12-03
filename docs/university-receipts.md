# University application receipts

Apply `sql/intex_university_receipt.sql` to the intended database after the inquiry triage and university workflow migrations. Apply it before deploying the release. The release bundle does not run SQL. The migration is safe to run again and keeps existing inquiry outbox entries compatible. Before the migration, applications still save and show the private link, but do not queue email. Existing applications are not backfilled.

Set the runtime `APP_URL` to the canonical public HTTPS origin (production defaults to `https://solomonrc.org`). Use the existing `RESEND_API_KEY` and stable `SESSION_SECRET` across all app instances. The worker derives a separate encryption key for queued receipt bodies from the session secret. Finish processing queued receipts before rotating the secret.

The deployment bundle includes the Elastic Beanstalk nginx location for private status paths. It uses the existing production application port, 5000, and omits those requests from nginx access, health and upstream error logs. Keep ALB access logging and email click tracking disabled for these links. Avoid recording private paths in any additional proxy or observability service.

The existing outbox worker sends only committed receipts. It uses the same provider idempotency key for each attempt and stops after three attempts or when the safe retry window expires. The encrypted body is cleared after provider acceptance or terminal failure. Provider acceptance and inbox arrival are separate events.

After deployment and migration, submit a clearly labeled practice application using a controlled inbox. Confirm inbox arrival, then open the emailed link in a signed-out browser and compare it with the on-screen link privately. Archive the practice application through the staff review queue after the check.

## Local integration test

Run `node test/university-workflow.e2e.mjs` with PostgreSQL tools available through `pg_config` or `PG_BIN`. The test starts a disposable database and replaces the email transport. Set `CHROME_BIN` to a Chrome executable to include a signed-out headless browser check.
