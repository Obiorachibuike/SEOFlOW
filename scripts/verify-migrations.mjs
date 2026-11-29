#!/usr/bin/env node
/**
 * Safe migration verification for SEOFlow.
 *
 * Read-only. This script never creates, alters, drops or deletes anything — it
 * only SELECTs from catalog tables. Use it before/after a deploy to confirm the
 * database matches the schema this release expects.
 *
 * Usage:
 *   DATABASE_URL=postgres://… node scripts/verify-migrations.mjs
 *   npm run db:verify
 *
 * Exit codes: 0 = healthy, 1 = problems found, 2 = could not run (bad config).
 * Output never contains credentials, hosts, SQL or row data.
 */

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_AUTH_TABLES = ["user", "session", "account", "verification"];
const REQUIRED_AUTH_COLUMNS = {
  user: ["id", "name", "email", "email_verified", "platform_role", "created_at", "updated_at"],
  session: ["id", "expires_at", "token", "user_id", "created_at", "updated_at"],
  account: ["id", "account_id", "provider_id", "user_id", "password", "created_at", "updated_at"],
  verification: ["id", "identifier", "value", "expires_at", "created_at", "updated_at"]
};

function loadEnv() {
  try {
    process.loadEnvFile?.();
  } catch {
    // No .env file present — rely on the process environment.
  }
}

function migrationFileCount() {
  const here = dirname(fileURLToPath(import.meta.url));
  const drizzleDir = join(here, "..", "drizzle");
  try {
    return readdirSync(drizzleDir).filter((file) => file.endsWith(".sql")).length;
  } catch {
    return null;
  }
}

function print(result) {
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  loadEnv();

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    print({
      ok: false,
      code: "AUTH_ENVIRONMENT_MISSING",
      message: "DATABASE_URL is not set in this environment.",
      action: "Set DATABASE_URL to the production connection string before running this check."
    });
    process.exit(2);
  }

  let Pool;
  try {
    ({ Pool } = await import("pg"));
  } catch {
    print({
      ok: false,
      code: "ORM_CONFIGURATION_ERROR",
      message: "The pg driver is not installed in this environment.",
      action: "Run npm ci before verifying migrations."
    });
    process.exit(2);
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 10_000,
    application_name: "seoflow-migration-check"
  });

  const started = Date.now();
  try {
    await pool.query("SELECT 1");

    const columns = await pool.query(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = ANY($1::text[])`,
      [REQUIRED_AUTH_TABLES]
    );
    const present = new Map();
    for (const row of columns.rows) {
      if (!present.has(row.table_name)) present.set(row.table_name, new Set());
      present.get(row.table_name).add(row.column_name);
    }

    const missingTables = [];
    const missingColumns = [];
    for (const table of REQUIRED_AUTH_TABLES) {
      const found = present.get(table);
      if (!found) {
        missingTables.push(table);
        continue;
      }
      for (const column of REQUIRED_AUTH_COLUMNS[table]) {
        if (!found.has(column)) missingColumns.push(`${table}.${column}`);
      }
    }

    let appliedMigrations = null;
    try {
      const journal = await pool.query("SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations");
      appliedMigrations = journal.rows[0]?.count ?? 0;
    } catch {
      appliedMigrations = null; // journal table absent: db:migrate never ran
    }

    const expectedMigrations = migrationFileCount();
    const healthy = missingTables.length === 0 && missingColumns.length === 0;

    print({
      ok: healthy,
      latencyMs: Date.now() - started,
      requiredTables: REQUIRED_AUTH_TABLES,
      missingTables,
      missingColumns,
      migrations: {
        expected: expectedMigrations,
        applied: appliedMigrations,
        journalPresent: appliedMigrations !== null,
        pending:
          expectedMigrations !== null && appliedMigrations !== null
            ? Math.max(0, expectedMigrations - appliedMigrations)
            : null
      },
      ...(healthy
        ? {}
        : {
            code: missingTables.length > 0 ? "DATABASE_TABLE_MISSING" : "DATABASE_COLUMN_MISSING",
            action:
              "Run `npm run db:migrate` against this database (it is additive and non-destructive), then re-run this check."
          })
    });
    process.exit(healthy ? 0 : 1);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : undefined;
    print({
      ok: false,
      code: "DATABASE_CONNECTION_ERROR",
      pgCode: code,
      message: "Could not inspect the database. The connection was refused, timed out, or the role lacks access.",
      action:
        "Verify DATABASE_URL, database firewall/allowlist rules and TLS settings. No data was modified by this check."
    });
    process.exit(1);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, code: "INTERNAL_ERROR", message: String(error?.message ?? error) }));
  process.exit(1);
});
