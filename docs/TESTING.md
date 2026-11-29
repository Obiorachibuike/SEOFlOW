# Tests and verification

## Automated checks

```bash
npm run db:validate
npm run typecheck
npm run lint
npm run test
npm run build
```

Vitest tests cover deterministic SEO analysis, crawl parser/security utilities, JSON body limits, AI response schemas, secret encryption, password hashing (`scrypt`), SMTP email delivery, payment primitives, DataForSEO response/normalization validation, PDF output, and project validation. Run focused tests with `npx vitest run src/lib/<module>/<name>.test.ts`.

Authentication and database coverage runs against in-process fakes and an embedded Postgres:

- `src/db/auth-integration.test.ts` boots **PGlite** (real PostgreSQL compiled to WASM), applies the checked-in migrations from `drizzle/`, and exercises the standard cookie-session authentication layer end to end: signup, verification email delivery and single-use verification callback, blocked sign-in before verification, session-backed sign-in and sign-out, wrong-password rejection, enumeration-safe duplicate registration, password reset with prior-session revocation, Google OAuth user linking, and signup against a database that was never migrated. No production or shared database is touched.
- `src/auth/password.test.ts` covers `crypto.scrypt` password hashing, unique salts, Unicode normalization, constant-time verification and malformed hash rejection.
- `src/db/index.test.ts` covers pool configuration (missing/malformed `DATABASE_URL`, non-PostgreSQL protocols, TLS resolution incl. `sslmode` passthrough and the `DATABASE_SSL` override, pool sizing clamps, and PgBouncer-safe startup configuration without unsupported `options`/`statement_timeout` parameters) and health/schema checks with a mocked driver.
- `src/db/migration-release.test.ts` proves Vercel preview builds skip migrations, production/unknown environments fail closed when `DATABASE_URL` is missing, `DATABASE_URL_UNPOOLED` is preferred when targeting the same database, and migrations isolate cleanly in the `seoflow` schema even on shared PostgreSQL databases with newer foreign Drizzle journals or conflicting `public` tables.
- `src/app/api/auth/auth-routes.test.ts` verifies the auth route handlers: `HttpOnly` cookie attributes, CSRF origin rejection, expected 4xx responses without reference IDs, and unexpected/database failures classified as `AUTH_DATABASE_ERROR` (or the classified database code) with a reference ID and no leaked internals.
- `src/app/api/health/health.test.ts` covers the public and restricted health endpoints (404-unauthorized behavior, super-admin access, 503 with reference ID, missing-table reporting).
- `src/lib/errors.test.ts`, `src/lib/logger.test.ts` cover classification, reference-ID stability across re-wraps, log redaction and structured output.
- `src/components/auth/auth-form.test.tsx` (jsdom) covers loading termination, duplicate-submit prevention, invalid-email rejection, verification notices, reference-ID display on 5xx failures, sanitized network/server errors and Google sign-in failure paths.

The integration suite does not boot a real pg-boss worker, test all tenant authorization paths against a live database, or make paid provider requests. Run migrations and smoke-test web/worker interactions in a disposable PostgreSQL environment before rollout.

## Playwright E2E

`npm run test:e2e` starts the local Next.js dev server and runs the two public-page Chromium smoke tests in `tests/e2e/`. Install Chromium first:

```bash
npx playwright install --with-deps chromium
npm run test:e2e
```

In a restricted network environment the browser download can fail; do not mark E2E as passed if Chromium is unavailable. These checked-in tests verify the home and sign-up pages, not authenticated project/database workflows.

## Provider and deployment tests still required

For each staging environment, add/run contract checks using test credentials for:

- SMTP email delivery, verification, password reset, cookie/origin enforcement and Google OAuth callbacks.
- PostgreSQL migrations and concurrent workspace plan/keyword/crawl limits; pg-boss retries, cancellation, graceful worker restart and SSE status.
- Project cross-tenant denial for every route, including PDF/CSV report exports and provider refreshes.
- Search Console consent, property mismatch, token refresh, quota and revocation.
- AI provider selection/fallback, timeout, malformed/untrusted output and accurate usage/cost accounting.
- DataForSEO response shape, no-results/provider-error paths, rate limiting and recorded provider cost. Confirm request billing in a test provider account.
- Stripe/Paystack price mismatch rejection, signed and invalid signatures, duplicate/out-of-order events, cancellation and renewal.

Record the provider sandbox/account and observed result in deployment evidence; never claim real-provider support is operational based solely on successful compilation or unit tests.
