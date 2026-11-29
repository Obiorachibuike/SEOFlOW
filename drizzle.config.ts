import "dotenv/config";
import { defineConfig } from "drizzle-kit";

const migrationDatabaseUrl =
  process.env.DATABASE_URL_UNPOOLED?.trim() ||
  process.env.POSTGRES_URL_NON_POOLING?.trim() ||
  process.env.DIRECT_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgres://postgres:postgres@localhost:5432/seoflow";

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
    url: migrationDatabaseUrl
  },
  strict: true,
  verbose: true
});
