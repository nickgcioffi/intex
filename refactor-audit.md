# INTEX post-refactor audit

**Verdict — FAIL for merge to `main` as submitted.** The extraction preserves the behavior of the 1,952-line monolith on the author’s branch to a high degree of confidence. The merge target contains a teammate’s database-backed university project board that the extraction missed. I reproduced the user-visible consequence. The candidate serves sample projects, and pairing its handler with main’s current template returns HTTP 500.

**One correction blocks the merge.** Carry main’s board handler into the public routes module, keep its template and SQL migration, and verify the resulting candidate. The field, consent, inquiry, authentication and deployment checks support retaining the modular design.

## Baseline and scope

Audited December 3, 2026. I used `998352bf919bf3b9bfbc31bfc865f4e784aff75f` (`nick`, “little fixes”) as the **extraction baseline**. It is the checked-out parent of the uncommitted changes and the merge base with main. I separately used `8eba17523783e8a7c40900fee6d556561d2b84c6` as the **merge-target baseline**. A read-only `git ls-remote` confirmed both branch tips on GitHub. Main includes `998352b` as its second parent and also includes the board contribution from `e14884f`. [Git comparison of the two baselines](https://github.com/nickgcioffi/intex/compare/998352bf919bf3b9bfbc31bfc865f4e784aff75f...8eba17523783e8a7c40900fee6d556561d2b84c6)

Against `998352b`, the working tree changes four tracked files (`README.md`, `index.js`, `package.json`, `scripts/bundle.sh`) and adds `refactor.md` and 17 JavaScript files under `src/`. The EJS templates, browser code, CSS, images, SQL, existing libraries, lockfile, tests, workflows and infrastructure match that baseline. Comparing the two Git trees independently isolated the teammate delta to the board handler, template and migration. This audit covers committed contributions on both branches and the supplied working tree.

## Findings

### High — The university board loses a merged teammate contribution

Main queries listed projects, joins their pillar names, orders by project ID and passes `projects` to EJS. Its template distinguishes an empty board from an unavailable database. The extracted handler passes an empty object. The branch’s older template hides that mismatch by rendering examples. Main’s migration adds `public_listing` with a private-by-default value. [Candidate handler, lines 353–356](src/routes/public.js#L353-L356) · [Candidate template, lines 5–29](views/public/university-projects.ejs#L5-L29) · [Main handler, lines 1885–1899](https://github.com/nickgcioffi/intex/blob/8eba17523783e8a7c40900fee6d556561d2b84c6/index.js#L1885-L1899) · [Main template, lines 15–30](https://github.com/nickgcioffi/intex/blob/8eba17523783e8a7c40900fee6d556561d2b84c6/views/public/university-projects.ejs#L15-L30) · [Main migration, lines 3–23](https://github.com/nickgcioffi/intex/blob/8eba17523783e8a7c40900fee6d556561d2b84c6/sql/intex_university_board.sql#L3-L23)

| Configuration tested | Observed response to `GET /university-projects` |
| --- | --- |
| Main handler and main template | Missing table → 503 with the unavailable message. Empty table → 200 with the empty state. One listed and one unlisted fictional project → 200 with only the listed project. |
| Working-tree handler and working-tree template | 200 with sample projects. The listed database row was absent. |
| Working-tree handler and main’s template | 500. EJS references the missing `projects` local at line 15. I selected main’s views directory on an isolated app instance to test this integration outcome. |

### Medium — The checked-in browser suite stops before withdrawal and revocation checks

The suite still expects a published photo URL in the map listing on first publication and republication. The detail-only change predates the extraction. Both unmodified suites failed at line 1037 after the direct JPEG GET and HEAD checks passed. This prevents the standard browser run from reaching unpublication, withdrawal, later account checks and schema rollback. The regular `npm test` command excludes this harness. [Test, lines 1030–1058](test/field-sync.e2e.mjs#L1030-L1058) · [Detail-only query, lines 279–305](src/routes/public.js#L279-L305) · [Test command, line 12](package.json#L12) · [Original detail-only change](https://github.com/nickgcioffi/intex/commit/b4e2dac)

In temporary copies I replaced both stale expectations with paired assertions. The listing must omit the URL and the corresponding project detail page must include it. Both suites then ran to completion, including invalidation of the old public ID, withdrawal and private-photo access checks. This confirms the implementation agent’s diagnosis and exercises the intended placement directly.

### Medium — A session-store error during an administrator’s own MFA reset loses the error handler

Both implementations call `next(error)` from the session-destruction callback, but the enclosing route accepts only `(req, res)`. A focused test supplied a successful transaction and a failing store callback. Both versions raised `ReferenceError: next is not defined` after the simulated commit. With an asynchronous store callback this can escape Express and terminate the process. The successful reset path and ordinary store operation are unaffected by this finding. [Candidate handler, lines 216–242](src/routes/staff.js#L216-L242) · [Baseline handler, lines 1110–1136](https://github.com/nickgcioffi/intex/blob/998352bf919bf3b9bfbc31bfc865f4e784aff75f/index.js#L1110-L1136)

### Low — The README lists admin aliases absent from both route tables

The README describes `/admin/login` and a redirect from `/admin` to `/admin/dashboard`. Express route matching found no endpoint for any of those three paths in either snapshot. The implemented entry points are `/login` and `/dashboard`. Correcting the handoff text would help teammates distinguish a documentation error from a route lost during the move. [README, lines 121–127](README.md#L121-L127) · [Login registration, lines 26–38](src/routes/auth.js#L26-L38) · [Dashboard registration, lines 5–12](src/routes/dashboard.js#L5-L12)

### Informational — Release packaging depends on including the new source files

All 17 `src/` files and `refactor.md` were untracked at audit time. The tested zip includes all 17 runtime modules. A change set containing only the four tracked edits would fail to start, and the README link needs the new document in the repository. Include the new files when preparing the eventual PR. [Root entry, lines 1–5](index.js#L1-L5) · [Package entry and startup, lines 5–13](package.json#L5-L13) · [Bundle allowlist, lines 8–13](scripts/bundle.sh#L8-L13) · [README link, lines 104–106](README.md#L104-L106)

## Verification of the extraction

| Area | Independent evidence against `998352b` |
| --- | --- |
| Routes and functions | Compared parsed JavaScript and the actual Express stack. All 59 original named function declarations were accounted for. The 58 outside the rewritten `createApp` matched after accounting for explicit database arguments on three helpers. All 78 registration call expressions matched after also accounting for the project-root path. The running apps exposed the same 66 endpoint registrations and 71 distinct method/path patterns including aliases. A separate POST registration installs only a parser. [Registration order](src/routes.js#L14-L64) |
| Middleware, authentication and CSRF | Compared mount paths, methods, handler order, names and arities in four configurations. Both stacks had 78 layers without sessions and 79 with sessions. Health and static serving precede the 64 KiB inquiry form parser, 16 KiB defaults and field-JSON exception. Sessions precede feature routes. Logout, public routes, 404 and error handling retain their positions. MFA still regenerates sessions, rechecks the active account, role, enrollment and password version, and enforces form CSRF. Field uploads check login, role, vault owner, rate limit and CSRF header before the 820 KiB parser. [App setup](src/app.js#L16-L43) · [Session and role checks](src/middleware/auth.js#L23-L84) · [MFA transaction](src/routes/auth.js#L72-L139) · [Upload guards](src/routes/field.js#L63-L77) |
| SQL, errors and connections | All 17 transaction call sites in the monolith survive with their callback bodies and query order. Checked Knex/TLS configuration, explicit database versus transaction handles, row locks, conflict handling and error mappings. Field errors retain their JSON status handling, missing consent tables retain their fallback, and ordinary errors retain their generic response. Production still uses one application Knex pool and a separate PostgreSQL session store. Shutdown clears the worker interval, closes the listener and destroys Knex. As before, the store has no explicit close in the server’s shutdown path. [Database configuration](src/database.js#L5-L51) · [Error handling](src/routes.js#L50-L64) · [Consent error handler](src/routes/photo-consent.js#L201-L204) · [Startup and shutdown](src/server.js#L9-L33) |
| Offline field work and photos | Service worker, offline shells, IndexedDB code and submission validation match the branch baseline byte for byte. Chromium and PostgreSQL exercised vault reopen offline, image conversion, media-write rollback, reconnect, retry after a lost response, concurrent submission, conflict comparison, account isolation, stale references and role revocation. The entry, receipt, media and links retain one transaction. Individual and guardian consent, verification, publication, new public IDs and withdrawal passed in the extended run. [Browser sync](public/field/field-sync.mjs#L39) · [Server transaction](src/routes/field.js#L75-L120) · [Photo eligibility](src/field-photos.js#L44-L53) · [Consent updates and audit event](src/routes/photo-consent.js#L138-L195) |
| Inquiry triage and staff tools | Public intake still writes the inquiry, related selections, CRM row and queued work together. The worker, owner lookup and mail/AI transports are created per app. Real database tests with simulated providers exercised concurrent worker calls, retries, approval, email deduplication, reminders and rollback. The browser also exercised staff creation/editing, editor grants, publishing and password resets. [Intake transaction](src/routes/public.js#L206-L232) · [Worker wiring](src/routes/inquiries.js#L14-L25) · [Review and response](src/routes/inquiries.js#L131-L162) · [Worker concurrency](lib/inquiry-workflow.js#L191-L208) |
| Imports and state | Traversed the local CommonJS graph from the root bridge, including direct-start imports. All 23 JavaScript modules resolved, with no cycle or missing destructured export. Directory and legacy file imports expose the same three functions. Settings, secrets, limiters and workflow state are created per app. The inquiry path array, about-page key and curated photo map moved to module scope. Their callers use them as read-only data. No request-specific state was found there. [Root and public API](src/index.js#L1-L8) · [Settings](src/const.js#L27-L48) · [Curated photos](src/field-photos.js#L12-L41) |

## Tests executed

Used temporary source snapshots, Node 26.10.0, npm 11.19.1, PostgreSQL 18.6 and Chromium through Playwright Core 1.65.0. Application processes received isolated environments. Browser runs created fresh databases, fictional users and synthetic photos. No live email or AI calls were needed.

| Check | Result |
| --- | --- |
| `npm run check` and `npm test` on each snapshot | Syntax checks passed. **28/28 tests passed on each** across app, MFA, database configuration, inquiry AI and mocked deployment. |
| Independent HTTP comparison | **80/80 matched** on status, body bytes and selected headers, including redirect, cache and content type. Covered all registered method/path patterns with anonymous requests, plus missing routes, static assets, PWA files and a photo HEAD request. |
| Unmodified and extended `test/field-sync.e2e.mjs` | Original harness failed on both at line 1037. Extended harness passed on both with the two listing/detail assertions described above. The repository test file was unchanged. |
| Production session continuity | An original app issued an `intex.sid` cookie backed by a disposable real PostgreSQL session table. The refactored app resumed the session with the same signing secret and CSRF token. Secure, HttpOnly, SameSite=Lax, eight-hour database expiry and CSRF-protected logout/deletion passed with a simulated HTTPS proxy header. |
| Target-specific probes | Reproduced the three university-board outcomes above. Separately reproduced the inherited MFA store-callback defect on both revisions. |
| Elastic Beanstalk artifact | Built the candidate zip and ran the repository’s unpacked `npm start` smoke test. All **121 expected files** were present. File contents matched the allowlist sources and the generated release marker matched the supplied version. A separate unpack succeeded with a clean offline `npm ci --omit=dev` (153 packages). Both direct entry points and `npm start` served the marked health response, EJS home, CSS, image, service worker and manifest. Direct starts from another working directory confirmed project-relative paths. Synthetic settings confirmed shell → `.env` → `local.env` precedence. |
| Startup and shutdown | Each startup command logged one listener. Direct entry points exited cleanly under SIGTERM and SIGINT. A separate instrumented database-enabled startup on the original and both candidate entry points observed one Knex pool, one immediate worker run, one unreferenced five-second timer and one Knex destroy on shutdown. |

The package lock and dependency declarations match the original. The repository’s Elastic Beanstalk configuration specifies Node 26 on Amazon Linux 2023 and supplies port 5000. Both versions fall back to 3000 when `PORT` is absent. The existing Procfile invokes `npm start`, and the deployment workflow builds and smoke-tests the zip before requesting AWS credentials. The local results support compatibility with that contract. [Package settings](package.json#L23-L46) · [Procfile](Procfile#L1) · [Platform and port](infra/stack.ts#L87-L120) · [Deployment workflow](.github/workflows/deploy.yml#L36-L42)

## Architecture and IS 403

The split improves navigation while retaining ordinary Express handlers and a single deployable application. A student can trace a field submission from the ordered guards through the database transaction in one file. All 35 standalone implementation comments in the original survive. The explanations of MFA locking, concurrent submission receipts and publishing rules sit beside the decisions they explain. That supports the course’s commenting objective. [MFA lock rationale](src/routes/auth.js#L72-L80) · [Concurrent receipt rationale](src/routes/field.js#L102-L109) · [Publication rationale](src/routes/public.js#L108-L118) · [Repository commenting guidance](docs/agents.md#L43-L48)

The least obvious dependency is that registering authentication returns the password-reset mail function consumed by staff routes. Registering inquiry routes likewise returns the workflow consumed by public intake. One short comment at the wiring site could explain why those features share the same per-app settings and worker. Further architectural layers would add little for this project. [Feature wiring](src/routes.js#L27-L48)

## Limits and prioritized actions

The comparison covers source, local runtime behavior and the package artifact. It does not establish every possible request, partial failure or production interleaving. The browser runs started with fresh profiles. Resuming a real user’s pre-release offline vault across a live deployment, Amazon Linux native execution, live RDS/TLS, ALB behavior and actual OpenAI/Resend delivery remain untested. Fault injection verified the MFA callback failure, not a production outage. No production records, secrets, infrastructure, Git history or application source were changed.

1. **Before merge**, port the board handler from `8eba175` to `src/routes/public.js` and preserve main’s EJS and migration. Add one focused board regression covering listed and unlisted rows, empty results and database unavailability. Run it on the actual integrated tree, along with the regular tests and bundle smoke check. Confirm the PR includes all new source modules.
2. **Restore the browser regression signal** by updating the two map assertions to cover both listing and detail placement. Keep the direct-photo and revocation assertions and rerun the unmodified repository harness after that change.
3. **Track the inherited self-reset error separately.** Give the POST handler its Express `next` argument and cover a failed store callback. The targeted test can be independent of deployment and the refactor.

**Final verdict — FAIL.** The university board is the merge blocker. The remaining evidence supports the extraction against its own branch baseline.

## Second pass

**Verdict — PASS for the audited merge blocker and local regressions.** On December 3, 2026, the integrated application passed the full browser regression, the application and infrastructure tests, and the deployment bundle smoke test.

- **University project board.** Merge commit `b170a4a` brought in audited main (`8eba175`) and moved its board handler into the public route module. The EJS template and migration match main byte for byte. The browser regression applies the migration in PostgreSQL and checks that the two listed projects appear in project ID order with joined pillar data, a pre-existing private project is omitted, an empty board returns HTTP 200, and a missing listing column returns HTTP 503. [Handler](src/routes/public.js#L353) · [Template](views/public/university-projects.ejs) · [Migration](sql/intex_university_board.sql) · [Regression](test/field-sync.e2e.mjs#L142)
- **Photo publication assertions.** Initial publication and republication each check that the map listing omits the photo URL and the corresponding project detail includes it. The direct JPEG GET and HEAD checks, old ID invalidation, withdrawal, and consent schema rollback all passed. [Browser assertions](test/field-sync.e2e.mjs#L1060)
- **Administrator MFA self-reset.** Commit `5bece9d` adds the Express `next` argument to the staff POST handler. The focused regression reproduced the uncaught `ReferenceError` before the fix. With the fix, an asynchronous store callback failure reaches the app’s error handler, returns HTTP 500, and leaves the committed MFA deletion intact. [Staff handler](src/routes/staff.js#L216) · [Regression](test/auth.test.js#L138)
- **Modular architecture.** The root entry point still forwards to `src`, and `src/routes.js` registers the board with the public routes. The route wiring now explains how staff uses the authentication module’s reset mail function and how public intake uses the per-app inquiry workflow. The README documents the board migration and the actual `/login` and `/dashboard` entry points. The merge tracks all 17 runtime modules. [Route wiring](src/routes.js#L27) · [Architecture guide](refactor.md) · [README](README.md#application-routes-and-authentication)

| Check | Result |
| --- | --- |
| `npm run check` | Passed. The browser harness and bundle script also passed syntax checks. |
| `npm test` | **29/29 passed**, including the asynchronous MFA store failure. |
| `node test/field-sync.e2e.mjs` | Passed using Chromium via Playwright Core 1.65.0 and a disposable PostgreSQL 18.6 cluster. The run reached the final consent schema rollback check. |
| `npm --prefix infra run check` and `npm --prefix infra test` | Type check passed and **9/9 tests passed**. |
| `npm run bundle -- refactor-pass2` and `node scripts/smoke-bundle.mjs refactor-pass2` | Passed. The unpacked app served the release marker at `/health`. All 17 runtime modules, the root entry point, and the board EJS template in the zip matched the working tree. |

The board migration ran only in the disposable test database. The browser suite used simulated OpenAI and Resend responses. Deployment and live service behavior remain outside this pass.
