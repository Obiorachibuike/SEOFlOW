#!/usr/bin/env node
import "dotenv/config";
/**
 * Apply the repository's Drizzle migrations inside SEOFlow's dedicated
 * `seoflow` PostgreSQL schema while holding a transaction-scoped row lock.
 *
 * Key guarantees:
 * 1. Dedicated `seoflow` schema & `seoflow.__drizzle_migrations` journal so
 *    shared PostgreSQL databases (e.g. Neon `neondb` hosting other Drizzle/Prisma
 *    apps with newer timestamps in `drizzle.__drizzle_migrations` or conflicting
 *    `public` table names) never cause SEOFlow migrations to be skipped or collide.
 * 2. PgBouncer / Neon `-pooler` safe: no StartupMessage `options` or
 *    `statement_timeout` parameters are sent during connection startup (which
 *    pooled proxies reject with SQLSTATE `08P01`). Instead, `lock_timeout`,
 *    `statement_timeout`, and `search_path` are applied via `set_config(..., true)`
 *    inside the migration transaction, and a matching direct URL
 *    (`DATABASE_URL_UNPOOLED` / `POSTGRES_URL_NON_POOLING` / `DIRECT_URL`) is
 *    automatically preferred when configured for the same database.
 * 3. Hash-verified, atomic execution: pending migrations are determined by
 *    manifest hash order (plus stale-journal recovery if all application tables
 *    were dropped), verified before `COMMIT`, and rolled back atomically on any
 *    verification mismatch.
 *
 * --vercel-release: skip preview/local Vercel builds, but fail closed if a
 * production build has no DATABASE_URL. `db:migrate` always applies migrations.
 */

import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DRIZZLE_DIR = join(ROOT, "drizzle");
export const TARGET_SCHEMA = "seoflow";
const LOCK_TIMEOUT = "10min";
const STATEMENT_TIMEOUT = "10min";

const AUTH_TABLE_COLUMNS = {
  user: ["id", "name", "email", "email_verified", "image", "platform_role", "created_at", "updated_at"],
  session: ["id", "expires_at", "token", "created_at", "updated_at", "ip_address", "user_agent", "user_id"],
  account: [
    "id", "account_id", "provider_id", "user_id", "access_token", "refresh_token", "id_token",
    "access_token_expires_at", "refresh_token_expires_at", "scope", "password", "created_at", "updated_at"
  ],
  verification: ["id", "identifier", "value", "expires_at", "created_at", "updated_at"]
};
const AUTH_CONSTRAINT_TYPES = {
  user: { user_pkey: "p", user_email_unique: "u" },
  session: { session_pkey: "p", session_token_unique: "u", session_user_id_user_id_fk: "f" },
  account: { account_pkey: "p", account_user_id_user_id_fk: "f" },
  verification: { verification_pkey: "p" }
};
const AUTH_INDEXES = [
  "user_pkey", "user_email_unique", "session_pkey", "session_token_unique", "session_user_id_idx",
  "account_pkey", "account_user_id_idx", "account_provider_account_uq", "verification_pkey",
  "verification_identifier_idx"
];

function print(value) {
  const stream = value.ok ? process.stdout : process.stderr;
  stream.write(`${JSON.stringify(value)}\n`);
}

function getSqlState(error) {
  const seen = new Set();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = current.code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

function failureCode(sqlState) {
  if (sqlState === "42P01") return "DATABASE_TABLE_MISSING";
  if (sqlState === "42703") return "DATABASE_COLUMN_MISSING";
  if (sqlState === "42501") return "DATABASE_PERMISSION_ERROR";
  if (sqlState === "28P01" || sqlState === "28000") return "DATABASE_AUTHENTICATION_ERROR";
  if (sqlState === "3F000" || sqlState === "3D000") return "DATABASE_SCHEMA_ERROR";
  if (sqlState?.startsWith("08") || sqlState === "57P03") return "DATABASE_CONNECTION_ERROR";
  if (sqlState === "57014") return "DATABASE_TIMEOUT_ERROR";
  return "DATABASE_MIGRATION_ERROR";
}

function resolveSsl(connectionString, env = process.env) {
  const override = env.DATABASE_SSL?.trim().toLowerCase();
  if (override === "disable") return false;
  if (override === "no-verify") return { rejectUnauthorized: false };
  if (env.DATABASE_CA_CERT?.trim()) {
    return { ca: env.DATABASE_CA_CERT.trim(), rejectUnauthorized: true };
  }
  if (new URL(connectionString).searchParams.has("sslmode")) return undefined;
  return env.NODE_ENV === "production" ? { rejectUnauthorized: true } : undefined;
}

function parsePostgresUrl(raw) {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function normalizePoolerHostname(hostname) {
  return hostname.toLowerCase().replace(/-pooler\./, ".");
}

/**
 * Resolve the PostgreSQL URL for migration execution. Requires a valid
 * `DATABASE_URL` (so releases fail closed if runtime DB config is missing), and
 * automatically prefers `DATABASE_URL_UNPOOLED` / `POSTGRES_URL_NON_POOLING` /
 * `DIRECT_URL` when configured for the same database endpoint.
 */
export function resolveMigrationConnectionString(env = process.env) {
  const primaryRaw = env.DATABASE_URL?.trim();
  if (!primaryRaw) {
    return {
      ok: false,
      action: "Set DATABASE_URL for the migration release step."
    };
  }

  const primary = parsePostgresUrl(primaryRaw);
  if (!primary) {
    return {
      ok: false,
      action: "Set DATABASE_URL to a valid PostgreSQL connection string."
    };
  }

  const directCandidates = [
    env.DATABASE_URL_UNPOOLED,
    env.POSTGRES_URL_NON_POOLING,
    env.DIRECT_URL
  ];
  for (const candidateRaw of directCandidates) {
    const trimmed = candidateRaw?.trim();
    const candidate = parsePostgresUrl(trimmed);
    if (
      candidate &&
      candidate.pathname === primary.pathname &&
      normalizePoolerHostname(candidate.hostname) === normalizePoolerHostname(primary.hostname)
    ) {
      return { ok: true, connectionString: trimmed, source: "unpooled" };
    }
  }

  return { ok: true, connectionString: primaryRaw, source: "primary" };
}

export function migrationManifest(drizzleDir = DRIZZLE_DIR) {
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"));
  return journal.entries.map((entry) => {
    const sqlText = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
    const statements = sqlText
      .split("--> statement-breakpoint")
      .map((chunk) => chunk.trim())
      .filter(Boolean);
    return {
      tag: entry.tag,
      createdAt: entry.when,
      hash: createHash("sha256").update(sqlText).digest("hex"),
      statements
    };
  });
}

async function verifyPostMigration(client, manifest) {
  const context = await client.query(
    "SELECT current_database() AS database_name, current_schema() AS schema_name, current_setting('search_path') AS search_path"
  );
  const schemaExistsResult = await client.query(
    "SELECT nspname FROM pg_namespace WHERE nspname = $1",
    [TARGET_SCHEMA]
  );
  const schemaExists = schemaExistsResult.rows.length > 0;

  const columns = await client.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = $2
        AND table_name = ANY($1::text[])`,
    [Object.keys(AUTH_TABLE_COLUMNS), TARGET_SCHEMA]
  );
  const present = new Map();
  for (const row of columns.rows) {
    if (!present.has(row.table_name)) present.set(row.table_name, new Set());
    present.get(row.table_name).add(row.column_name);
  }

  const missingTables = [];
  const missingColumns = [];
  for (const [table, expectedColumns] of Object.entries(AUTH_TABLE_COLUMNS)) {
    const actualColumns = present.get(table);
    if (!actualColumns) {
      missingTables.push(table);
      continue;
    }
    for (const column of expectedColumns) {
      if (!actualColumns.has(column)) missingColumns.push(`${table}.${column}`);
    }
  }

  const constraints = await client.query(
    `SELECT table_relation.relname AS table_name, constraint_row.conname AS constraint_name,
            constraint_row.contype AS constraint_type, constraint_row.convalidated AS validated
       FROM pg_constraint AS constraint_row
       JOIN pg_class AS table_relation ON table_relation.oid = constraint_row.conrelid
       JOIN pg_namespace AS table_schema ON table_schema.oid = table_relation.relnamespace
      WHERE table_schema.nspname = $2
        AND table_relation.relname = ANY($1::text[])`,
    [Object.keys(AUTH_CONSTRAINT_TYPES), TARGET_SCHEMA]
  );
  const constraintMap = new Map(constraints.rows.map((row) => [
    `${row.table_name}.${row.constraint_name}`,
    { type: row.constraint_type, validated: row.validated }
  ]));
  const missingConstraints = [];
  for (const [table, expected] of Object.entries(AUTH_CONSTRAINT_TYPES)) {
    for (const [name, type] of Object.entries(expected)) {
      const actual = constraintMap.get(`${table}.${name}`);
      if (!actual || actual.type !== type || !actual.validated) missingConstraints.push(`${table}.${name}`);
    }
  }

  const indexes = await client.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = $2 AND indexname = ANY($1::text[])",
    [AUTH_INDEXES, TARGET_SCHEMA]
  );
  const presentIndexes = new Set(indexes.rows.map((row) => row.indexname));
  const missingIndexes = AUTH_INDEXES.filter((name) => !presentIndexes.has(name));

  const appliedResult = await client.query(
    `SELECT hash, created_at FROM "${TARGET_SCHEMA}"."__drizzle_migrations" ORDER BY created_at ASC, id ASC`
  );
  const applied = appliedResult.rows;
  const historyMatches = applied.length === manifest.length && manifest.every((expected, index) => {
    const actual = applied[index];
    return actual?.hash === expected.hash && Number(actual?.created_at) === expected.createdAt;
  });

  if (
    !schemaExists || missingTables.length || missingColumns.length ||
    missingConstraints.length || missingIndexes.length || !historyMatches
  ) {
    const error = new Error("Post-migration verification did not match the committed migration manifest");
    error.code = !schemaExists
      ? "3F000"
      : missingTables.length
        ? "42P01"
        : missingColumns.length
          ? "42703"
          : "55000";
    error.verification = {
      schema: schemaExists ? TARGET_SCHEMA : (context.rows[0]?.schema_name ?? null),
      missingTables,
      missingColumns,
      missingConstraints,
      missingIndexes,
      migrationHistoryMatches: historyMatches
    };
    throw error;
  }

  return {
    database: context.rows[0].database_name,
    schema: TARGET_SCHEMA,
    searchPath: context.rows[0].search_path,
    migrationCount: applied.length
  };
}

/**
 * Execute all pending SEOFlow migrations and verify the post-migration catalog
 * atomically inside a single locked transaction on `client`.
 */
export async function applyMigrationsWithVerification(client, manifest = migrationManifest()) {
  await client.query(`CREATE SCHEMA IF NOT EXISTS "${TARGET_SCHEMA}"`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS "${TARGET_SCHEMA}"."__seoflow_migration_lock" (
      lock_id boolean PRIMARY KEY DEFAULT true CHECK (lock_id),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('lock_timeout', $1, true)", [LOCK_TIMEOUT]);
    await client.query("SELECT set_config('statement_timeout', $1, true)", [STATEMENT_TIMEOUT]);
    await client.query("SELECT set_config('search_path', $1, true)", [`${TARGET_SCHEMA}, public`]);
    await client.query(
      `INSERT INTO "${TARGET_SCHEMA}"."__seoflow_migration_lock" (lock_id) VALUES (true) ON CONFLICT (lock_id) DO NOTHING`
    );
    await client.query(
      `SELECT lock_id FROM "${TARGET_SCHEMA}"."__seoflow_migration_lock" WHERE lock_id = true FOR UPDATE`
    );

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${TARGET_SCHEMA}"."__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint NOT NULL
      )
    `);

    let appliedRows = (
      await client.query(
        `SELECT id, hash, created_at FROM "${TARGET_SCHEMA}"."__drizzle_migrations" ORDER BY created_at ASC, id ASC`
      )
    ).rows;

    // If all application tables in `seoflow` were dropped manually while the
    // journal table remained, clear the stale journal so the full manifest runs.
    if (appliedRows.length > 0) {
      const appTables = await client.query(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = $1
            AND table_type = 'BASE TABLE'
            AND table_name NOT IN ('__drizzle_migrations', '__seoflow_migration_lock')`,
        [TARGET_SCHEMA]
      );
      if (appTables.rows.length === 0) {
        await client.query(`DELETE FROM "${TARGET_SCHEMA}"."__drizzle_migrations"`);
        appliedRows = [];
      }
    }

    const validPrefix =
      appliedRows.length <= manifest.length &&
      appliedRows.every((row, index) => row.hash === manifest[index].hash);

    if (validPrefix) {
      for (let index = appliedRows.length; index < manifest.length; index += 1) {
        const migration = manifest[index];
        for (const statement of migration.statements) {
          await client.query(statement);
        }
        await client.query(
          `INSERT INTO "${TARGET_SCHEMA}"."__drizzle_migrations" ("hash", "created_at") VALUES ($1, $2)`,
          [migration.hash, migration.createdAt]
        );
      }
    }

    const result = await verifyPostMigration(client, manifest);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function main() {
  const releaseOnly = process.argv.includes("--vercel-release");
  if (releaseOnly && ["preview", "development"].includes(process.env.VERCEL_ENV ?? "")) {
    print({ ok: true, skipped: true, reason: "not a Vercel production build" });
    return;
  }
  if (releaseOnly && process.env.VERCEL_ENV !== "production") {
    print({
      ok: false,
      code: "DATABASE_CONFIGURATION_ERROR",
      referenceId: randomUUID(),
      action: "Vercel did not identify this as production, preview or development; the deployment is stopped safely."
    });
    process.exitCode = 2;
    return;
  }

  const resolved = resolveMigrationConnectionString(process.env);
  if (!resolved.ok) {
    print({
      ok: false,
      code: "DATABASE_CONFIGURATION_ERROR",
      referenceId: randomUUID(),
      action: resolved.action
    });
    process.exitCode = 2;
    return;
  }

  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString: resolved.connectionString,
    ssl: resolveSsl(resolved.connectionString),
    max: 1,
    connectionTimeoutMillis: 15_000,
    query_timeout: 610_000,
    application_name: "seoflow-release-migrations"
  });

  let client;
  try {
    client = await pool.connect();
    const result = await applyMigrationsWithVerification(client, migrationManifest());
    print({ ok: true, ...result });
  } catch (error) {
    const sqlState = getSqlState(error);
    print({
      ok: false,
      code: failureCode(sqlState),
      ...(sqlState ? { sqlState } : {}),
      referenceId: randomUUID(),
      ...(error?.verification ? { verification: error.verification } : {}),
      action: "The release was stopped before serving traffic. Verify database permissions and migration history; see the correlated deployment log for this reference ID."
    });
    process.exitCode = 1;
  } finally {
    client?.release();
    await pool.end().catch(() => undefined);
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((error) => {
    // Never print driver messages, URLs, SQL text or stack traces from a deploy.
    print({
      ok: false,
      code: failureCode(getSqlState(error)),
      ...(getSqlState(error) ? { sqlState: getSqlState(error) } : {}),
      referenceId: randomUUID(),
      action: "The migration release process failed safely. Inspect database configuration and retry after reviewing the correlated deployment logs."
    });
    process.exitCode = 1;
  });
}
