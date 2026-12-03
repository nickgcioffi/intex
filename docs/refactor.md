# index.js refactor

`npm start` runs [src/index.js](src/index.js). Follow it to [src/server.js](src/server.js) for environment loading, the HTTP listener, the inquiry worker timer, and shutdown. [src/app.js](src/app.js) builds the Express app and configures EJS and sessions. The root [index.js](index.js) forwards existing imports and direct startup commands to the code in `src`.

## Initialization and shared code

| File | What moved there |
| --- | --- |
| [src/const.js](src/const.js) | Shared settings, including roles, time limits, cookie and content keys, and the initialization of per-app settings from the environment. |
| [src/database.js](src/database.js) | PostgreSQL and TLS configuration, Knex pool creation, and query helpers shared by multiple routes. |
| [src/account.js](src/account.js) | MFA encryption and hashing, password reset signatures, staff form validation, and account email delivery. |
| [src/middleware/auth.js](src/middleware/auth.js) | Session regeneration, CSRF checks, and login and role checks. |
| [src/field-photos.js](src/field-photos.js) | Shared photo consent and publication queries and curated detail photos. |

## Finding a route

[src/routes.js](src/routes.js) registers the route files in the original Express order. Health, static files, and request parsers are registered before sessions. Feature routes are registered after sessions, and the 404 and error handlers are registered last.

| Route file | What to look for |
| --- | --- |
| [auth.js](src/routes/auth.js) | Login, MFA, and password reset. Logout is registered in `src/routes.js` at its original position. |
| [dashboard.js](src/routes/dashboard.js) | Staff dashboard and pending item counts. |
| [inquiries.js](src/routes/inquiries.js) | Staff inbox, inquiry review and follow-up, workflow setup, and the existing `/fih` route. |
| [content.js](src/routes/content.js) | Content drafts, publishing, and editor access. |
| [staff.js](src/routes/staff.js) | Staff account administration. |
| [field.js](src/routes/field.js) | Field pages, sync API, and staff review of field entries. |
| [photo-consent.js](src/routes/photo-consent.js) | Photo consent administration and public photo serving. |
| [public.js](src/routes/public.js) | Public pages, inquiry forms, business profiles, impact reporting, and the university project board. |

Staff routes use the password reset mail function configured by the authentication routes. Public intake uses the per-app workflow configured by the inquiry routes. Both are passed explicitly in [src/routes.js](src/routes.js).

The university board reads listed projects through the shared Knex pool and renders [its EJS template](views/public/university-projects.ejs). The [board migration](sql/intex_university_board.sql) gives existing projects a private default and seeds two listed projects.

The move required new imports and exports and explicit database arguments for shared query helpers. Project-relative paths still resolve `views`, `css`, `public`, `.env`, and `local.env` from the repository root. The deployment bundle now includes `src`, and `npm run check` covers the root entry point and every JavaScript file under `src`.

## Verification

- In the first pass, `npm run check` and all 28 tests in `npm test` passed. The unpacked deployment bundle started with `npm start` and served `/health`.
- The first pass confirmed the original and refactored apps registered the same routes and middleware in the same order, with and without sessions.
- The browser regression now checks that the impact map omits published photo URLs and the corresponding project detail includes them after publication and republication. It also exercises the university board against a disposable PostgreSQL database.
- See the [refactor audit](refactor-audit.md) for integrated verification.
