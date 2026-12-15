# Error codes, diagnostics and reference IDs

SEOFlow classifies every authentication failure instead of returning a generic
"unexpected error". Each failure is classified once, at the boundary where it
occurs, and then preserved through logging and the HTTP response.

## How an error travels

```
PostgreSQL / pg / Drizzle
        │  SQLSTATE / driver code read from the error AND its cause chain
        ▼
src/lib/errors.ts          classifyAuthError() → specific code + metadata
        │  (never re-wraps a known error into a generic one)
        ▼
src/auth/index.ts          operation boundaries: auth.signin.lookup,
        │                  auth.session.create, auth.signup.password-hash, …
        ▼
src/auth/http.ts           one reference ID, one structured log line,
        │                  structured JSON response + x-reference-id header
        ▼
src/lib/client-errors.ts   sanitises the message, adds title/action
        │
        ▼
components/auth/auth-error-banner.tsx   renders title, message, action,
                                        error code and reference ID
```

## Response shape

Every authentication route returns the same envelope, including expected 4xx
outcomes:

```json
{
  "success": false,
  "error": {
    "code": "DATABASE_TABLE_MISSING",
    "message": "A required database table is missing. The database migrations may not have been applied.",
    "category": "database",
    "referenceId": "108e9014-5cf3-4202-9b5b-9e31d0a9d620",
    "retryable": false,
    "action": "Contact the application administrator to verify that database migrations have been applied.",
    "severity": "critical",
    "status": 500,
    "operation": "auth.signup.lookup"
  },
  "code": "DATABASE_TABLE_MISSING",
  "message": "…",
  "referenceId": "108e9014-…",
  "retryable": false
}
```

The top-level `code`, `message`, `referenceId` and `retryable` fields mirror the
nested values so older clients keep working. Unexpected failures also return an
`x-reference-id` response header.

Expected client outcomes (wrong password, unverified email, validation failure,
invalid/expired token, cross-site rejection) intentionally carry **no**
reference ID: there is no incident to investigate.

## Error code reference

| Code | Category | HTTP | Retryable | Meaning / first action |
| --- | --- | --- | --- | --- |
| `DATABASE_CONFIGURATION_ERROR` | database | 500 | no | Database configuration mismatch (e.g. 3D000 missing database, mismatched pooled/direct targets, unrecognized release env). |
| `DATABASE_ENV_VAR_MISSING` | database | 500 | no | Required database env var (`DATABASE_URL` for runtime or `DATABASE_URL_UNPOOLED` for migrations) is unset. |
| `DATABASE_INVALID_URL` | database | 500 | no | Malformed or non-PostgreSQL connection string (invalid syntax, protocol, or missing host). |
| `DATABASE_DNS_ERROR` | database | 503 | yes | DNS resolution failure (`ENOTFOUND`, `EAI_AGAIN`, `EAI_NONAME`). Verify database hostname and DNS. |
| `DATABASE_SSL_ERROR` | database | 503 | no | TLS/SSL handshake or certificate verification failure (`ERR_TLS_*`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_HAS_EXPIRED`). Verify `sslmode=verify-full` or `DATABASE_CA_CERT`. |
| `DATABASE_PROTOCOL_ERROR` | database | 503 | no | PostgreSQL wire protocol violation (`08P01`) outside a known pooler context. Inspect driver/server protocol compatibility. |
| `DATABASE_POOLER_INCOMPATIBLE` | database | 500 | no | Operation or startup parameter rejected by a connection pooler (e.g. PgBouncer `08P01` unsupported startup parameter, prepared statement collision `42P05`/`26000`, or pooled `-pooler` URL passed to migrations). Use `DATABASE_URL_UNPOOLED` for migrations. |
| `DATABASE_CONNECTION_ERROR` | database | 503 | yes | Database unreachable (08000-08007, 57P01-57P03, ECONNREFUSED, ECONNRESET, ENETUNREACH). Check host, allowlist, and availability. |
| `DATABASE_TIMEOUT_ERROR` | database | 503 | yes | Connect, query, statement, or lock timeout (ETIMEDOUT, CONNECT_TIMEOUT, 57014, 57P05, 55P03). Check provider status and slow queries. |
| `DATABASE_POOL_EXHAUSTED` | database | 503 | yes | Too many connections (53300/53400). Review pool sizing and provider limits. |
| `DATABASE_AUTHENTICATION_ERROR` | database | 500 | no | Bad DB credentials (28P01, 28000, "password authentication failed"). Fix the DB role/password. |
| `DATABASE_PERMISSION_ERROR` | database | 500 | no | Role lacks privileges (42501). Grant the missing privileges. |
| `DATABASE_TABLE_MISSING` | database | 500 | no | **Migrations not applied** (42P01). Run `npm run db:migrate` against `DATABASE_URL_UNPOOLED`. |
| `DATABASE_COLUMN_MISSING` | database | 500 | no | Schema older than the release (42703). Run `npm run db:migrate` against `DATABASE_URL_UNPOOLED`. |
| `DATABASE_MIGRATION_HISTORY_MISSING` | database | 500 | no | Drizzle migration journal (`drizzle.__drizzle_migrations`) is missing. Initialize via `npm run db:migrate` against `DATABASE_URL_UNPOOLED`. |
| `DATABASE_SCHEMA_ERROR` | database | 500 | no | Schema mismatch (3F000, 42883, schema-drift detector). Review migration history. |
| `DATABASE_CONSTRAINT_ERROR` | database | 409 | no | Constraint violation (23502/23503/23505/23514). Usually a duplicate or stale form. |
| `DATABASE_QUERY_ERROR` | database | 500 | no | Any other SQLSTATE. Read `details.pgCode` / `details.sqlState` in the log. |
| `DATABASE_MIGRATION_ERROR` | database | 500 | no | A Drizzle migration run failed. See the deployment runbook. |
| `ORM_QUERY_ERROR` | orm | 500 | no | Drizzle raised without an attached SQLSTATE. Check the ORM layer. |
| `ORM_CONFIGURATION_ERROR` | orm | 500 | no | ORM/driver initialisation is invalid. Review the deployment config. |
| `AUTH_SECRET_MISSING` | configuration | 500 | no | `AUTH_SECRET`/`SESSION_SECRET` unset in production. Set it. |
| `AUTH_SECRET_INVALID` | configuration | 500 | no | Secret shorter than 32 characters in production. Replace it. |
| `AUTH_ENVIRONMENT_MISSING` | configuration | 500 | no | Another required variable is absent. Complete the env. |
| `AUTH_CONFIGURATION_ERROR` | configuration | 500 | no | Malformed configuration, e.g. `NEXT_PUBLIC_APP_URL` is not an absolute URL. |
| `AUTH_INVALID_CREDENTIALS` / `INVALID_EMAIL_OR_PASSWORD` | authentication | 401 | — | Email/password mismatch. Deliberately generic to prevent account enumeration. |
| `AUTH_EMAIL_NOT_VERIFIED` / `EMAIL_NOT_VERIFIED` | authentication | 403 | — | Verify the email address first. |
| `AUTH_PASSWORD_HASH_ERROR` | authentication | 500 | yes | scrypt failed while hashing (signup/reset). Not a user error. |
| `AUTH_PASSWORD_VERIFY_ERROR` | authentication | 500 | yes | scrypt failed while verifying — distinct from "wrong password". |
| `AUTH_SESSION_CREATE_ERROR` | authentication | 503 | yes | Credentials were valid but the session row could not be inserted. |
| `AUTH_SESSION_LOOKUP_ERROR` | authentication | 500 | yes | Session read failed. |
| `AUTH_SESSION_INVALID` | authentication | 401 | — | Session expired or unknown. |
| `AUTH_VALIDATION_ERROR` / `VALIDATION_ERROR` | validation | 400 | — | Body failed validation; `error.issues` lists the fields. |
| `INVALID_OR_EXPIRED_TOKEN` | authentication | 400 | — | Verification/reset link is stale, used or forged. |
| `AUTH_RATE_LIMITED` / `RATE_LIMITED` | rate_limit | 429 | yes | Too many attempts; honour `Retry-After`. |
| `EMAIL_DELIVERY_ERROR` | email | 500 | yes | SMTP send failed or SMTP is unconfigured in production. |
| `GOOGLE_OAUTH_CONFIGURATION_ERROR` / `OAUTH_NOT_CONFIGURED` | oauth | 503 | no | Google client id/secret missing or redirect URI wrong. |
| `GOOGLE_OAUTH_ERROR` / `AUTH_OAUTH_ERROR` | oauth | 502 | yes | Token exchange or userinfo failed. |
| `AUTH_VERIFICATION_ERROR` | authentication | 500 | yes | Verification token issue/consume failed. |
| `AUTH_PASSWORD_RESET_ERROR` | authentication | 500 | yes | Reset token issue/apply failed. |
| `AUTH_INTERNAL_ERROR` | internal | 500 | no | Unclassified failure inside an auth route. Read the log. |
| `INTERNAL_ERROR` | internal | 500 | no | Unclassified failure in a non-auth route. |

Deprecated but still emitted for older callers: `DATABASE_CONNECTION_TIMEOUT`
(superseded by `DATABASE_TIMEOUT_ERROR`), `AUTH_DATABASE_ERROR`,
`AUTH_SIGNUP_FAILED`, `AUTH_LOGIN_FAILED`, `AUTH_SESSION_ERROR`.

## Operation boundaries

Each step reports the operation that failed, so a log line names the exact stage:

| Operation | Raised by |
| --- | --- |
| `auth.signup.lookup` / `auth.signup.create-user` | `signUpEmail()` — user read, then user + credential insert |
| `auth.signup.password-hash` | `signUpEmail()` — scrypt hashing |
| `auth.verification-token.verify` / `.reset` | token issuance for verification / reset |
| `auth.signin.lookup` / `auth.signin.password-verify` | `signInEmail()` — credential read, then scrypt verify |
| `auth.session.create` / `.lookup` | `createSessionForUser()`, `getSession()` |
| `auth.signout` | `signOut()` |
| `auth.verify-email.lookup` / `.confirm` | `verifyEmail()` |
| `auth.resend-verification.lookup` | `resendVerificationEmail()` |
| `auth.reset-password.request-lookup` / `.lookup` / `.password-hash` / `.apply` | `requestPasswordReset()`, `resetPassword()` |
| `auth.oauth.google.user` | `signInOrCreateGoogleUser()` |

A wrong password returns `INVALID_EMAIL_OR_PASSWORD` (401) — never a hashing
failure. `AUTH_PASSWORD_VERIFY_ERROR` is reserved for the KDF actually erroring.

## Correlation, logging and redaction

Unexpected failures emit exactly one structured JSON line:

```json
{"severity":"critical","timestamp":"…","service":"seoflow","event":"AUTH_REQUEST_FAILED",
 "operation":"auth.signin","code":"DATABASE_TABLE_MISSING","category":"database",
 "severity":"critical","referenceId":"108e9014-…","requestId":"…","method":"POST",
 "path":"/api/auth/sign-in","statusCode":500,"retryable":false,"latencyMs":12,
 "errorName":"DrizzleQueryError","errorMessage":"Database operation failed","pgCode":"42P01",
 "details":{"pgCode":"42P01","reason":"undefined_table"}}
```

Search the runtime logs for the reference ID the user reports. Passwords, hashes,
session tokens, cookies, authorization headers, OAuth secrets, verification
tokens, connection strings and email addresses are redacted by key and by value
pattern before the line is written.

## Database and migration diagnostics

`npm run db:verify` (`scripts/verify-migrations.mjs`) is a **read-only** check
that never creates, alters or deletes data. It verifies:

- connectivity (`SELECT 1`)
- presence of `user`, `session`, `account`, `verification`
- presence of every required column
- actual database and dedicated `seoflow` schema presence (every Drizzle table and journal table is explicitly scoped to `seoflow`)
- authentication primary/unique/foreign-key constraints and required indexes
- migration journal hashes and recorded timestamps against every committed SQL file

```bash
DATABASE_URL=postgres://… npm run db:verify   # exit 0 healthy, 1 problems, 2 bad config
```

No destructive migration is run automatically. `npm run db:migrate` runs the
Drizzle migration API with a transaction-scoped PostgreSQL row lock;
`npm run db:release` applies that same workflow only for a Vercel production
build. The build stops on migration or post-migration verification failure, so
Vercel cannot promote code that expects a schema the database has not reached.

`npm run auth:verify-config` (`scripts/verify-auth-config.mjs`) checks the
authentication environment without reading values: it reports presence, the
secret's length class, whether `NEXT_PUBLIC_APP_URL` is an absolute https URL,
and whether SMTP/Google OAuth are fully configured. It exits non-zero when a
blocking variable is missing.

`GET /api/health/database` and `GET /api/health/auth` expose the same checks
(read-only), including `missingTables`, `missingColumns`, `migrationRequired`,
`appliedMigrations` and per-integration configuration flags — booleans, counts
and codes only, never secret values.

## Environment variables verified in production

Presence/validity is checked without printing values:

| Variable | Required | Failure code shown by diagnostics |
| --- | --- | --- |
| `DATABASE_URL` | yes | `DATABASE_CONFIGURATION_ERROR` |
| `AUTH_SECRET` (or `SESSION_SECRET`) | yes, ≥32 chars | `AUTH_SECRET_MISSING` / `AUTH_SECRET_INVALID` |
| `NEXT_PUBLIC_APP_URL` | yes, absolute https | `AUTH_CONFIGURATION_ERROR` |
| `SMTP_HOST` / `SMTP_USER` / `SMTP_PASSWORD` | yes for email | `EMAIL_DELIVERY_ERROR` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | yes for Google sign-in | `GOOGLE_OAUTH_CONFIGURATION_ERROR` |
| `SECRETS_ENCRYPTION_KEY` | yes for integrations | — |
| `HEALTH_DIAGNOSTICS_KEY` | optional | — |

## What users never see

SQL statements, table/column names, SQLSTATEs, hosts, ports, usernames,
connection strings, stack traces, secret values, session/verification tokens and
whether a given email address has an account.
