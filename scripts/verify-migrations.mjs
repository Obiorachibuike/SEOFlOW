#!/usr/bin/env node
/**
 * Read-only production schema and migration-history verification for SEOFlow's
 * dedicated `seoflow` PostgreSQL schema.
 * No DDL or data changes are made, and no PgBouncer-incompatible startup
 * parameters (`options`, `statement_timeout`) are sent. Output contains only
 * safe catalog metadata; connection strings, row data, SQL text and driver
 * messages are never printed.
 *
 * Exit codes: 0 = healthy, 1 = database/schema/history problem, 2 = bad config.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DRIZZLE_DIR = join(ROOT, "drizzle");
const TARGET_SCHEMA = "seoflow";
const REQUIRED_AUTH_COLUMNS = {
  user: ["id", "name", "email", "email_verified", "image", "platform_role", "created_at", "updated_at"],
  session: ["id", "expires_at", "token", "created_at", "updated_at", "ip_address", "user_agent", "user_id"],
  account: [
    "id", "account_id", "provider_id", "user_id", "access_token", "refresh_token", "id_token",
    "access_token_expires_at", "refresh_token_expires_at", "scope", "password", "created_at", "updated_at"
  ],
  verification: ["id", "identifier", "value", "expires_at", "created_at", "updated_at"]
};
const REQUIRED_AUTH_CONSTRAINT_TYPES = {
  user: { user_pkey: "p", user_email_unique: "u" },
  session: { session_pkey: "p", session_token_unique: "u", session_user_id_user_id_fk: "f" },
  account: { account_pkey: "p", account_user_id_user_id_fk: "f" },
  verification: { verification_pkey: "p" }
};
const REQUIRED_AUTH_INDEXES = [
  "user_pkey", "user_email_unique", "session_pkey", "session_token_unique", "session_user_id_idx",
  "account_pkey", "account_user_id_idx", "account_provider_account_uq", "verification_pkey",
  "verification_identifier_idx"
];

function loadEnv() {
  try {
    process.loadEnvFile?.();
  } catch {
    // No .env file is present; use the environment provided by the operator.
  }
}

function print(value) {
  (value.ok ? process.stdout : process.stderr).write(`${JSON.stringify(value, null, 2)}\n`);
}

function sqlStateFrom(error) {
  const seen = new Set();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (typeof current.code === "string" && /^[0-9A-Z]{5}$/.test(current.code)) return current.code;
    current = current.cause;
  }
  return undefined;
}

function codeFrom(sqlState) {
  if (sqlState === "42P01") return "DATABASE_TABLE_MISSING";
  if (sqlState === "42703") return "DATABASE_COLUMN_MISSING";
  if (sqlState === "42501") return "DATABASE_PERMISSION_ERROR";
  if (sqlState === "28P01" || sqlState === "28000") return "DATABASE_AUTHENTICATION_ERROR";
  if (sqlState === "3F000" || sqlState === "3D000") return "DATABASE_SCHEMA_ERROR";
  if (sqlState?.startsWith("08") || sqlState === "57P03") return "DATABASE_CONNECTION_ERROR";
  if (sqlState === "57014") return "DATABASE_TIMEOUT_ERROR";
  return "DATABASE_MIGRATION_HISTORY_ERROR";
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

function readManifest() {
  const journal = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8"));
  const sqlFiles = readdirSync(DRIZZLE_DIR).filter((name) => name.endsWith(".sql")).sort();
  const entries = journal.entries;
  const tags = new Set(entries.map((entry) => `${entry.tag}.sql`));
  const contiguous = entries.every((entry, index) => entry.idx === index);
  const unique = tags.size === entries.length;
  if (!contiguous || !unique || sqlFiles.length !== entries.length || sqlFiles.some((name) => !tags.has(name))) {
    throw new Error("The checked-in Drizzle migration journal and SQL files are inconsistent");
  }

  return entries.map((entry) => {
    const sql = readFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8");
    return {
      tag: entry.tag,
      createdAt: entry.when,
      hash: createHash("sha256").update(sql).digest("hex")
    };
  });
}

async function main() {
  loadEnv();
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    print({
      ok: false,
      code: "DATABASE_CONFIGURATION_ERROR",
      referenceId: randomUUID(),
      action: "Set DATABASE_URL to a PostgreSQL connection string before running the read-only verification."
    });
    process.exit(2);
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
    process.exit(2);
  }

  let manifest;
  try {
    manifest = readManifest();
  } catch {
    print({
      ok: false,
      code: "DATABASE_MIGRATION_HISTORY_ERROR",
      referenceId: randomUUID(),
      action: "Review the checked-in Drizzle migration files and metadata before deployment."
    });
    process.exit(1);
  }

  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString,
    ssl: resolveSsl(connectionString),
    max: 1,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
    application_name: "seoflow-readonly-schema-check"
  });

  try {
    const started = Date.now();
    const context = await pool.query(
      "SELECT current_database() AS database_name, current_schema() AS schema_name, current_setting('search_path') AS search_path"
    );
    const schemaCheck = await pool.query(
      "SELECT nspname FROM pg_namespace WHERE nspname = $1",
      [TARGET_SCHEMA]
    );
    const schemaPresent = schemaCheck.rows.length > 0;

    const columns = await pool.query(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = $2
          AND table_name = ANY($1::text[])`,
      [Object.keys(REQUIRED_AUTH_COLUMNS), TARGET_SCHEMA]
    );
    const present = new Map();
    for (const row of columns.rows) {
      if (!present.has(row.table_name)) present.set(row.table_name, new Set());
      present.get(row.table_name).add(row.column_name);
    }

    const missingTables = [];
    const missingColumns = [];
    for (const [table, expectedColumns] of Object.entries(REQUIRED_AUTH_COLUMNS)) {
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
        WHERE table_schema.nspname = $2
          AND table_relation.relname = ANY($1::text[])`,
      [Object.keys(REQUIRED_AUTH_CONSTRAINT_TYPES), TARGET_SCHEMA]
    );
    const constraintMap = new Map(constraints.rows.map((row) => [
      `${row.table_name}.${row.constraint_name}`,
      { type: row.constraint_type, validated: row.validated }
    ]));
    const missingConstraints = [];
    for (const [table, expected] of Object.entries(REQUIRED_AUTH_CONSTRAINT_TYPES)) {
      for (const [name, type] of Object.entries(expected)) {
        const actual = constraintMap.get(`${table}.${name}`);
        if (!actual || actual.type !== type || !actual.validated) missingConstraints.push(`${table}.${name}`);
      }
    }

    const indexes = await pool.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = $2 AND indexname = ANY($1::text[])",
      [REQUIRED_AUTH_INDEXES, TARGET_SCHEMA]
    );
    const presentIndexes = new Set(indexes.rows.map((row) => row.indexname));
    const missingIndexes = REQUIRED_AUTH_INDEXES.filter((name) => !presentIndexes.has(name));

    let applied = null;
    try {
      const history = await pool.query(
        `SELECT hash, created_at FROM "${TARGET_SCHEMA}"."__drizzle_migrations" ORDER BY created_at ASC, id ASC`
      );
      applied = history.rows;
    } catch (error) {
      const state = sqlStateFrom(error);
      if (state !== "42P01" && state !== "3F000") throw error;
      // No journal table/schema means the migration runner has never initialized this DB.
    }

    const historyMatches = applied !== null && applied.length === manifest.length && manifest.every((expected, index) => {
      const actual = applied[index];
      return actual?.hash === expected.hash && Number(actual?.created_at) === expected.createdAt;
    });
    const contextRow = context.rows[0];
    const healthy =
      schemaPresent &&
      missingTables.length === 0 &&
      missingColumns.length === 0 &&
      missingConstraints.length === 0 &&
      missingIndexes.length === 0 &&
      historyMatches;

    print({
      ok: healthy,
      latencyMs: Date.now() - started,
      database: contextRow?.database_name ?? null,
      currentSchema: schemaPresent ? TARGET_SCHEMA : (contextRow?.schema_name ?? null),
      searchPath: contextRow?.search_path ?? null,
      expectedSchema: TARGET_SCHEMA,
      schemaPresent,
      authTables: Object.keys(REQUIRED_AUTH_COLUMNS),
      missingTables,
      missingColumns,
      missingConstraints,
      missingIndexes,
      migrations: {
        expected: manifest.length,
        applied: applied?.length ?? 0,
        journalPresent: applied !== null,
        historyMatches
      },
      ...(!healthy
        ? {
            code:
              missingTables.length > 0
                ? "DATABASE_TABLE_MISSING"
                : missingColumns.length > 0
                  ? "DATABASE_COLUMN_MISSING"
                  : !schemaPresent || missingConstraints.length > 0 || missingIndexes.length > 0
                    ? "DATABASE_SCHEMA_ERROR"
                    : "DATABASE_MIGRATION_HISTORY_ERROR",
            referenceId: randomUUID(),
            action: "Run `npm run db:migrate` through the serialized release workflow, then repeat `npm run db:verify`."
          }
        : {})
    });
    process.exitCode = healthy ? 0 : 1;
  } catch (error) {
    const sqlState = sqlStateFrom(error);
    print({
      ok: false,
      code: codeFrom(sqlState),
      ...(sqlState ? { sqlState } : {}),
      referenceId: randomUUID(),
      action: "Database inspection failed. Check the connection, role permissions, schema access and migration history; no data was modified."
    });
    process.exitCode = 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main().catch(() => {
  print({
    ok: false,
    code: "DATABASE_MIGRATION_HISTORY_ERROR",
    referenceId: randomUUID(),
    action: "The read-only verification failed safely. Review the correlated operator log and retry."
  });
  process.exitCode = 1;
});
