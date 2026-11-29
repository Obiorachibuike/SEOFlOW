#!/usr/bin/env node
import "dotenv/config";
/**
 * Apply the repository's Drizzle migrations while holding a transaction-scoped
 * row lock in the Drizzle schema. Unlike session advisory locks, a row lock
 * remains reliable through transaction-pooling PostgreSQL proxies. This keeps
 * simultaneous Vercel production builds and operator runs from racing through
 * Drizzle's migration journal.
 *
 * --vercel-release: skip preview/local Vercel builds, but fail closed if a
 * production build has no DATABASE_URL. `db:migrate` always applies migrations.
 * This process is a release/build step only; it is never imported by requests.
 */

import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DRIZZLE_DIR = join(ROOT, "drizzle");
const LOCK_TIMEOUT = "10min";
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

function resolveSsl(connectionString) {
  const override = process.env.DATABASE_SSL?.trim().toLowerCase();
  if (override === "disable") return false;
  if (override === "no-verify") return { rejectUnauthorized: false };
  if (process.env.DATABASE_CA_CERT?.trim()) {
    return { ca: process.env.DATABASE_CA_CERT.trim(), rejectUnauthorized: true };
  }
  if (new URL(connectionString).searchParams.has("sslmode")) return undefined;
  return process.env.NODE_ENV === "production" ? { rejectUnauthorized: true } : undefined;
}

function migrationManifest() {
  const journal = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8"));
  return journal.entries.map((entry) => {
    const contents = readFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`));
    return {
      tag: entry.tag,
      createdAt: entry.when,
      hash: createHash("sha256").update(contents).digest("hex")
    };
  });
}

async function acquireLock(client) {
  // Drizzle creates this schema itself if necessary. Creating the lock object
  // here is safe to repeat and lets two first-time releases serialize too.
  await client.query("CREATE SCHEMA IF NOT EXISTS drizzle");
  await client.query(`
    CREATE TABLE IF NOT EXISTS drizzle.__seoflow_migration_lock (
      lock_id boolean PRIMARY KEY DEFAULT true CHECK (lock_id),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('lock_timeout', $1, true)", [LOCK_TIMEOUT]);
    await client.query("INSERT INTO drizzle.__seoflow_migration_lock (lock_id) VALUES (true) ON CONFLICT (lock_id) DO NOTHING");
    await client.query("SELECT lock_id FROM drizzle.__seoflow_migration_lock WHERE lock_id = true FOR UPDATE");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function verifyPostMigration(pool, manifest) {
  const context = await pool.query(
    "SELECT current_database() AS database_name, current_schema() AS schema_name, current_setting('search_path') AS search_path"
  );
  const columns = await pool.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])`,
    [Object.keys(AUTH_TABLE_COLUMNS)]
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

  const constraints = await pool.query(
    `SELECT table_relation.relname AS table_name, constraint_row.conname AS constraint_name,
            constraint_row.contype AS constraint_type, constraint_row.convalidated AS validated
       FROM pg_constraint AS constraint_row
       JOIN pg_class AS table_relation ON table_relation.oid = constraint_row.conrelid
       JOIN pg_namespace AS table_schema ON table_schema.oid = table_relation.relnamespace
      WHERE table_schema.nspname = 'public'
        AND table_relation.relname = ANY($1::text[])`,
    [Object.keys(AUTH_CONSTRAINT_TYPES)]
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

  const indexes = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])",
    [AUTH_INDEXES]
  );
  const presentIndexes = new Set(indexes.rows.map((row) => row.indexname));
  const missingIndexes = AUTH_INDEXES.filter((name) => !presentIndexes.has(name));

  const appliedResult = await pool.query(
    "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at ASC"
  );
  const applied = appliedResult.rows;
  const historyMatches = applied.length === manifest.length && manifest.every((expected, index) => {
    const actual = applied[index];
    return actual?.hash === expected.hash && Number(actual?.created_at) === expected.createdAt;
  });

  if (
    context.rows[0]?.schema_name !== "public" || missingTables.length || missingColumns.length ||
    missingConstraints.length || missingIndexes.length || !historyMatches
  ) {
    const error = new Error("Post-migration verification did not match the committed migration manifest");
    error.code = missingTables.length
      ? "42P01"
      : missingColumns.length
        ? "42703"
        : context.rows[0]?.schema_name !== "public"
          ? "3F000"
          : "55000";
    error.verification = {
      schema: context.rows[0]?.schema_name ?? null,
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
    schema: context.rows[0].schema_name,
    searchPath: context.rows[0].search_path,
    migrationCount: applied.length
  };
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

  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    print({
      ok: false,
      code: "DATABASE_CONFIGURATION_ERROR",
      referenceId: randomUUID(),
      action: "Set DATABASE_URL for the migration release step."
    });
    process.exitCode = 2;
    return;
  }

  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    parsed = null;
  }
  if (!parsed || !["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname) {
    print({
      ok: false,
      code: "DATABASE_CONFIGURATION_ERROR",
      referenceId: randomUUID(),
      action: "Set DATABASE_URL to a valid PostgreSQL connection string."
    });
    process.exitCode = 2;
    return;
  }

  const [{ Pool }, { drizzle }, { migrate }] = await Promise.all([
    import("pg"),
    import("drizzle-orm/node-postgres"),
    import("drizzle-orm/node-postgres/migrator")
  ]);
  const existingOptions = parsed.searchParams.get("options")?.trim() ?? "";
  // Keep ORM table mappings and the schema verifier anchored to public even if
  // a hosting role has a custom search_path configured.
  const pool = new Pool({
    connectionString,
    options: `${existingOptions} -c search_path=public`.trim(),
    ssl: resolveSsl(connectionString),
    max: 2,
    connectionTimeoutMillis: 10_000,
    query_timeout: 610_000,
    statement_timeout: 600_000,
    application_name: "seoflow-release-migrations"
  });

  let lockClient;
  let locked = false;
  try {
    await pool.query("SELECT 1");
    lockClient = await pool.connect();
    await acquireLock(lockClient);
    locked = true;

    await migrate(drizzle(pool), {
      migrationsFolder: DRIZZLE_DIR,
      migrationsSchema: "drizzle",
      migrationsTable: "__drizzle_migrations"
    });
    const result = await verifyPostMigration(pool, migrationManifest());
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
    if (lockClient && locked) {
      // Releasing this transaction drops the FOR UPDATE row lock, even when
      // the migration throws. The persistent lock row itself is harmless.
      await lockClient.query("ROLLBACK").catch(() => undefined);
    }
    lockClient?.release();
    await pool.end().catch(() => undefined);
  }
}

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
