# Deployment and operations

## Process topology

Deploy one **Next.js web service** and at least one **long-lived Node.js worker** as separate services. Both connect to the same PostgreSQL database. The worker must not be placed in a short-lived serverless function: it consumes pg-boss jobs and may process a crawl for minutes. The web app may be deployed to a managed Next.js host (including Vercel), but run `npm run worker` on a persistent Node/container platform.

```text
Browser ──HTTPS──> Next.js web ──> PostgreSQL + pg-boss tables
                          │                    ▲
                          └── provider APIs    │
Persistent Node worker ────────────────────────┘
```

Scale web and worker independently. pg-boss coordinates queue claiming through PostgreSQL; do not run crawls inline in a request handler. The local `docker-compose.yml` provisions only PostgreSQL for development.

## Release sequence

1. Provision PostgreSQL with TLS, backups, monitoring, network access for web/worker and a role that can create/use the pg-boss schema. Create a separate database per environment.
2. Configure deployment secrets (see `.env.example` and [integrations](INTEGRATIONS.md)). The web and worker need `DATABASE_URL` (Neon pooled `-pooler` endpoint in production); production schema migrations (`npm run db:release` / `npm run db:migrate`) and Drizzle Kit require `DATABASE_URL_UNPOOLED` (Neon direct endpoint without `-pooler` pointing to the exact same project, branch, and database). The web needs auth and feature-provider secrets. The worker needs crawl controls and database access. Do not put any secret in a `NEXT_PUBLIC_*` variable.
3. Generate and inspect migrations in development, then validate the committed migration journal with `npm run db:validate`. CI must run `npm ci --legacy-peer-deps`, `npm run typecheck`, `npm run lint`, `npm run test` and `npm run build`.
4. **Vercel:** `vercel.json` runs `npm run db:release` before `npm run build`. The release command runs only in `VERCEL_ENV=production`; previews skip it and an unknown environment, missing `DATABASE_URL_UNPOOLED`, pooled `-pooler` URL, or mismatched pooled/direct target stops the build immediately (no silent fallback to pooled `DATABASE_URL`). It connects over a single direct `pg.Client` (no PgBouncer-rejected StartupMessage `options` or `statement_timeout`), applies pending migrations atomically inside the dedicated `seoflow` PostgreSQL schema (`seoflow.__drizzle_migrations`) while holding a locked transaction (`seoflow.__seoflow_migration_lock` + session advisory lock), so concurrent builds serialize cleanly and shared PostgreSQL databases with foreign Drizzle journals or `public` tables never collide. The successful build verifies the expected `seoflow` authentication columns, primary/unique/foreign-key constraints, required indexes and Drizzle migration hashes before Vercel can serve/promote the deployment. Never invoke migrations in request handlers or per serverless instance.
5. **Other platforms:** configure `DATABASE_URL_UNPOOLED` and run `npm run db:migrate` exactly once as a release task before deploying dependent code, then run the read-only `npm run db:verify`. The migration role needs permission to create/use the `seoflow` schema and apply committed DDL inside `seoflow`. Keep this task outside web and worker startup.
6. Run `npm run db:seed` after migrations. For initial administrator setup, create and verify the account, set `ADMIN_EMAIL`, re-run seed, confirm access to `/dashboard/admin`, then remove the bootstrap variable.
7. Deploy the web app with `npm run start` on the platform's assigned port. Deploy a separate persistent worker with `npm run worker`. Ensure the worker has graceful SIGTERM time to drain its active job.
8. Smoke-test `GET /api/health`, sign-in/email delivery, workspace isolation, one small robots-allowed crawl, SSE progress, report download and provider-specific staging flows.

Use the same `AUTH_SECRET`, `SECRETS_ENCRYPTION_KEY` and canonical public origin across web instances in an environment. Configure `NEXT_PUBLIC_APP_URL` to the externally visible HTTPS origin; set the Search Console callback URI to the exact public callback URL. Configure the host to accept the correct forwarded HTTPS scheme so secure cookies and provider callback URLs remain valid.

## Platform considerations

- **Serverless web hosts:** keep the web API request duration/body limits and SSE/proxy idle timeout compatible with your host. Crawls are not serverless tasks; only request enqueueing and status delivery occur in the web app.
- **Persistent worker:** restart on failure, retain logs, allow SIGTERM/SIGINT, alert on crash loops, queue backlog and stale `running` crawls. A single worker is sufficient for basic testing; production concurrency and database connection capacity must be load-tested before scaling.
- **Database:** pg-boss uses PostgreSQL. Size connection limits for web instances, workers and operator jobs. Monitor migrations, transaction latency, table growth (`rate_limit_buckets`, crawl pages/issues and usage records), disk/backup health and restore tests.
- **Outbound network:** the web and worker need HTTPS egress to only the enabled providers and crawled public origins. Enforce egress controls in addition to application SSRF checks. Configure robots-aware crawl limits and upstream proxy timeouts.
- **Observability:** `/api/health` reports minimal liveness plus database reachability; `/api/health/database` and `/api/health/auth` add detailed diagnostics for authorized operators only (diagnostics key or super-admin session; otherwise 404). Monitor web error rate/latency and worker liveness separately. Alert on `SEO_DATA_PROVIDER_*`, `GOOGLE_*`, billing webhook failures and pg-boss retry/failure counts without logging secrets or raw user documents.

## Web deployment environment variables

Set these environment variables in your hosting platform — never in `NEXT_PUBLIC_*` beyond what the app already exposes, and never in the repository:

| Variable | Required | Notes |
| --- | --- | --- |
| `DATABASE_URL` | yes | Pooled PostgreSQL URL (`-pooler` on Neon). Add `?sslmode=verify-full` (SEOFlow also normalizes `sslmode=require`/`prefer`/`verify-ca` to `verify-full`). Used for runtime queries, auth, and worker traffic only. |
| `DATABASE_URL_UNPOOLED` | yes (production migrations) | Direct (unpooled) PostgreSQL URL (without `-pooler` on Neon) targeting the same project, branch, and database as `DATABASE_URL`, with `?sslmode=verify-full`. Required by `npm run db:release`, `npm run db:migrate`, and `drizzle.config.ts`. |
| `AUTH_SECRET` | yes | High-entropy, `openssl rand -base64 32` or longer. Distinct from `SECRETS_ENCRYPTION_KEY`. |
| `NEXT_PUBLIC_APP_URL` | yes | Exact public origin, e.g. `https://<app>.example.com` — **never** a database URL. |
| `SECRETS_ENCRYPTION_KEY` | yes | Base64 32 bytes; encrypts AI/search-console credentials at rest. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD` / `SMTP_FROM` | yes for production email verification & resets | Without SMTP, email delivery fails closed in production (`EMAIL_DELIVERY_ERROR`). |
| `REQUIRE_EMAIL_VERIFICATION` | optional | Defaults to `true`. Set to `false` only if you explicitly want new accounts verified on sign-up without email confirmation. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `NEXT_PUBLIC_GOOGLE_OAUTH_ENABLED` | optional | Configure all three to enable Google sign-in; register `<origin>/api/auth/callback/google`. |
| `HEALTH_DIAGNOSTICS_KEY` | recommended | Enables `GET /api/health/database` and `/api/health/auth` for operators via `Authorization: Bearer …`. |
| `DATABASE_SSL` / `DATABASE_CA_CERT` | optional | TLS overrides when the URL cannot carry `sslmode` (private CA). |

The **worker cannot run in a short-lived serverless function** — deploy it on a persistent Node/container host with the same `DATABASE_URL`.

After setting variables, trigger a redeploy. Verify with:

```bash
curl -s https://<your-deployment>/api/health                     # {"status":"ok",...}
curl -s -H "Authorization: Bearer $HEALTH_DIAGNOSTICS_KEY" https://<your-deployment>/api/health/database
curl -s -H "Authorization: Bearer $HEALTH_DIAGNOSTICS_KEY" https://<your-deployment>/api/health/auth
```

A green build does **not** prove a working database path. `GET /api/health` returning `200` and the sign-up/sign-in flow completing against a real browser are the required checks. See [errors](ERRORS.md) for the reference-ID troubleshooting flow and structured runtime log format.

## Backups, upgrades and recovery

Use managed encrypted backups or tested `pg_dump`/restore procedures; protect `SECRETS_ENCRYPTION_KEY` separately. A database restore without the correct encryption key loses the ability to decrypt provider tokens.

Deploy schema changes with expand/contract migrations when rolling out multiple web versions. Keep migrations forward-only unless a reviewed rollback is explicitly authored; restoring a backup is safer than guessing a reverse SQL operation. Never reset or regenerate production schema from ORM state.
