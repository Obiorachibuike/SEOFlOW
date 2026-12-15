import "dotenv/config";
import { defineConfig } from "drizzle-kit";
import {
  prepareConnectionUrlAndSsl,
  resolveMigrationDatabaseUrl
} from "./src/db/connection-utils.mjs";

const OFFLINE_LOCAL_PLACEHOLDER = "postgres://postgres:postgres@localhost:5432/seoflow";

function resolveDrizzleKitUrl(): string {
  const isProd = process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";
  const hasDirect = Boolean(process.env.DATABASE_URL_UNPOOLED?.trim());
  const hasRuntime = Boolean(process.env.DATABASE_URL?.trim());

  // Offline schema checks (e.g. `drizzle-kit check` in CI) do not open a
  // network connection and have no database env vars configured.
  if (!hasDirect && !hasRuntime && !isProd) {
    return OFFLINE_LOCAL_PLACEHOLDER;
  }

  // Drizzle Kit executes schema DDL and migration history operations that
  // require a direct (unpooled) PostgreSQL connection (`DATABASE_URL_UNPOOLED`).
  // Never silently fall back to a pooled `-pooler` connection.
  const resolved = resolveMigrationDatabaseUrl(process.env, { requireUnpooled: isProd });
  if (!resolved.ok) {
    throw new Error(`[${resolved.code}] ${resolved.reason}. ${resolved.action}`);
  }

  return prepareConnectionUrlAndSsl(resolved.connectionString, process.env).connectionString;
}

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  schemaFilter: ["seoflow"],
  migrations: {
    schema: "seoflow",
    table: "__drizzle_migrations"
  },
  dbCredentials: {
    url: resolveDrizzleKitUrl()
  },
  strict: true,
  verbose: true
});
