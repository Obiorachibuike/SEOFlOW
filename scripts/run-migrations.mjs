#!/usr/bin/env node
import "dotenv/config";
/**
 * Apply SEOFlow's Drizzle migrations inside SEOFlow's dedicated `seoflow`
 * PostgreSQL schema over a dedicated direct (unpooled) connection
 * (`DATABASE_URL_UNPOOLED`), serialized via a transaction-scoped row lock in
 * `seoflow.__seoflow_migration_lock` (and session advisory lock when available).
 *
 * Key guarantees:
 * 1. Dedicated `seoflow` schema & `seoflow.__drizzle_migrations` journal so
 *    shared PostgreSQL databases (e.g. Neon `neondb` hosting other Drizzle/Prisma
 *    apps with newer timestamps in `drizzle.__drizzle_migrations` or conflicting
 *    `public` table names) never cause SEOFlow migrations to be skipped or collide.
 * 2. Direct connection enforcement (`DATABASE_URL_UNPOOLED`) in production:
 *    production releases (`--vercel-release` / `NODE_ENV=production`) never
 *    silently fall back to pooled `DATABASE_URL`, reject pooled `-pooler` /
 *    PgBouncer endpoints (`DATABASE_POOLER_INCOMPATIBLE`), and fail closed if
 *    `DATABASE_URL` and `DATABASE_URL_UNPOOLED` reference different Neon
 *    endpoints or databases (`DATABASE_CONFIGURATION_ERROR`).
 * 3. No StartupMessage `options` or `statement_timeout` parameters are sent
 *    during connection startup (preventing SQLSTATE `08P01`), and TLS is
 *    normalized to strict verified `sslmode=verify-full` via
 *    `src/db/connection-utils.mjs`.
 * 4. Hash-verified, atomic execution: pending migrations are determined by
 *    manifest hash order (plus stale-journal recovery if all application tables
 *    were dropped), verified before `COMMIT`, and rolled back atomically on any
 *    verification mismatch.
 * 5. Granular, secret-free error classification across all 13 database failure
 *    categories preserving original SQLSTATE / driver codes and unique
 *    reference IDs.
 */

import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildMigrationClientConfig,
  classifyDatabaseFailure,
  resolveMigrationDatabaseUrl
} from "../src/db/connection-utils.mjs";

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

function emitClassifiedFailure(error, { operation, meta, effectiveSslMode, exitCode = 1 }) {
  const classified = classifyDatabaseFailure(error, {
    operation,
    context: "migration",
    meta,
    effectiveSslMode
  });
  print({
    ok: false,
    code: classified.code,
    category: classified.category,
    operation: classified.operation,
    ...(classified.sqlState ? { sqlState: classified.sqlState } : {}),
    ...(classified.driverCode ? { driverCode: classified.driverCode } : {}),
    referenceId: classified.referenceId,
    retryable: classified.retryable,
    diagnostics: classified.diagnostics,
    ...(error?.verification ? { verification: error.verification } : {}),
    action: classified.action
  });
  process.exitCode = exitCode;
}

/**
 * Resolve the direct PostgreSQL connection string for migration execution.
 *
 * - Production (`requireUnpooled: true`, or `VERCEL_ENV === "production"` /
 *   `NODE_ENV === "production"`): strictly requires `DATABASE_URL_UNPOOLED`
 *   (no silent fallback to pooled `DATABASE_URL`).
 * - Rejects pooled (`-pooler` / PgBouncer) endpoints with
 *   `DATABASE_POOLER_INCOMPATIBLE`.
 * - Verifies that `DATABASE_URL` and `DATABASE_URL_UNPOOLED` reference the same
 *   Neon endpoint and database when both are present, failing closed with
 *   `DATABASE_CONFIGURATION_ERROR` on mismatch.
 */
export function resolveMigrationConnectionString(env = process.env, options = {}) {
  const resolved = resolveMigrationDatabaseUrl(env, options);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      category: resolved.category,
      envName: resolved.envName,
      reason: resolved.reason,
      ...(resolved.meta ? { meta: resolved.meta } : {}),
      ...(resolved.diagnostics ? { diagnostics: resolved.diagnostics } : {}),
      action: resolved.action
    };
  }
  return {
    ok: true,
    connectionString: resolved.connectionString,
    envName: resolved.envName,
    source: resolved.envName === "DATABASE_URL_UNPOOLED" ? "unpooled" : "primary",
    meta: resolved.meta
  };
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

  let applied = null;
  try {
    const appliedResult = await client.query(
      `SELECT hash, created_at FROM "${TARGET_SCHEMA}"."__drizzle_migrations" ORDER BY created_at ASC, id ASC`
    );
    applied = appliedResult.rows;
  } catch (error) {
    if (error?.code === "42P01" || error?.code === "3F000") {
      const historyError = new Error(`relation "${TARGET_SCHEMA}.__drizzle_migrations" does not exist`);
      historyError.code = error.code;
      historyError.verification = {
        schema: schemaExists ? TARGET_SCHEMA : (context.rows[0]?.schema_name ?? null),
        missingTables,
        missingColumns,
        missingConstraints,
        missingIndexes,
        migrationHistoryPresent: false,
        migrationHistoryMatches: false
      };
      throw historyError;
    }
    throw error;
  }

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
      migrationHistoryPresent: true,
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
      category: "configuration",
      operation: "migration.release_gate",
      referenceId: randomUUID(),
      retryable: false,
      action: "Vercel did not identify this as production, preview or development; the deployment is stopped safely."
    });
    process.exitCode = 2;
    return;
  }

  const resolved = resolveMigrationConnectionString(process.env, {
    requireUnpooled: releaseOnly || process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production"
  });
  if (!resolved.ok) {
    print({
      ok: false,
      code: resolved.code,
      category: resolved.category,
      operation: "migration.config",
      referenceId: randomUUID(),
      retryable: false,
      diagnostics: {
        envName: resolved.envName,
        reason: resolved.reason,
        ...(resolved.meta ? { hostKind: resolved.meta.hostKind, isPooled: resolved.meta.isPooled } : {}),
        ...(resolved.diagnostics ?? {})
      },
      action: resolved.action
    });
    process.exitCode = 2;
    return;
  }

  const { Client } = await import("pg");
  const { clientConfig, effectiveSslMode } = buildMigrationClientConfig(resolved.connectionString, process.env);
  const client = new Client(clientConfig);
  let currentOperation = "migration.connect";
  let connected = false;

  try {
    currentOperation = "migration.connect";
    await client.connect();
    connected = true;

    currentOperation = "migration.apply";
    const result = await applyMigrationsWithVerification(client, migrationManifest());
    print({
      ok: true,
      ...result,
      connection: {
        envName: resolved.envName,
        hostKind: resolved.meta.hostKind,
        effectiveSslMode
      }
    });
  } catch (error) {
    emitClassifiedFailure(error, {
      operation: currentOperation,
      meta: resolved.meta,
      effectiveSslMode,
      exitCode: 1
    });
  } finally {
    if (connected) {
      await client.end().catch(() => undefined);
    }
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((error) => {
    // Never print driver messages, URLs, SQL text or stack traces from a deploy.
    emitClassifiedFailure(error, {
      operation: "migration.fatal",
      exitCode: 1
    });
  });
}
