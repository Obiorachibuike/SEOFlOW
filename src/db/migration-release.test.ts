import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  applyMigrationsWithVerification,
  migrationManifest,
  resolveMigrationConnectionString,
  TARGET_SCHEMA
} from "../../scripts/run-migrations.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = "scripts/run-migrations.mjs";

async function runRelease(env: Partial<NodeJS.ProcessEnv>) {
  try {
    const result = await execFileAsync(process.execPath, [scriptPath, "--vercel-release"], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      timeout: 10_000
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    return { code: Number(failure.code), stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

describe("Vercel migration release gate", () => {
  it("skips preview builds without opening a database connection", async () => {
    const result = await runRelease({ VERCEL_ENV: "preview", DATABASE_URL: "" });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, skipped: true });
    expect(result.stdout).not.toContain("postgres://");
  });

  it("fails closed for production when DATABASE_URL is absent", async () => {
    const result = await runRelease({ VERCEL_ENV: "production", DATABASE_URL: "", DATABASE_URL_UNPOOLED: "" });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, code: "DATABASE_CONFIGURATION_ERROR" });
    expect(result.stderr).not.toContain("postgres://");
  });

  it("fails closed when Vercel has not identified the deployment environment", async () => {
    const result = await runRelease({ VERCEL_ENV: "", DATABASE_URL: "" });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, code: "DATABASE_CONFIGURATION_ERROR" });
  });
});

describe("resolveMigrationConnectionString", () => {
  it("prefers DATABASE_URL_UNPOOLED when it targets the same Neon database as DATABASE_URL", () => {
    const resolved = resolveMigrationConnectionString({
      DATABASE_URL: "postgresql://neondb_owner:secret@ep-frosty-river-1234-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require",
      DATABASE_URL_UNPOOLED: "postgresql://neondb_owner:secret@ep-frosty-river-1234.us-east-1.aws.neon.tech/neondb?sslmode=require"
    });
    expect(resolved).toEqual({
      ok: true,
      connectionString: "postgresql://neondb_owner:secret@ep-frosty-river-1234.us-east-1.aws.neon.tech/neondb?sslmode=require",
      source: "unpooled"
    });
  });

  it("falls back to DATABASE_URL when DATABASE_URL_UNPOOLED targets an unrelated database", () => {
    const resolved = resolveMigrationConnectionString({
      DATABASE_URL: "postgresql://neondb_owner:secret@ep-new-db-9999-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require",
      DATABASE_URL_UNPOOLED: "postgresql://neondb_owner:secret@ep-old-db-1111.us-east-1.aws.neon.tech/otherdb?sslmode=require"
    });
    expect(resolved).toEqual({
      ok: true,
      connectionString: "postgresql://neondb_owner:secret@ep-new-db-9999-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require",
      source: "primary"
    });
  });
});

describe("applyMigrationsWithVerification (PostgreSQL via PGlite)", () => {
  it("applies the SEOFlow schema idempotently on a clean database", async () => {
    const db = new PGlite();
    try {
      const manifest = migrationManifest();
      const first = await applyMigrationsWithVerification(db, manifest);
      expect(first.schema).toBe(TARGET_SCHEMA);
      expect(first.migrationCount).toBe(manifest.length);

      const second = await applyMigrationsWithVerification(db, manifest);
      expect(second.schema).toBe(TARGET_SCHEMA);
      expect(second.migrationCount).toBe(manifest.length);
    } finally {
      await db.close();
    }
  }, 60_000);

  it("succeeds without collision when sharing a database that has newer foreign Drizzle migrations and conflicting public tables", async () => {
    const db = new PGlite();
    try {
      // Simulate another Drizzle project (e.g. Aurex) already migrated in `public`
      // with a timestamp ahead of SEOFlow's manifest and overlapping table names.
      await db.exec(`
        CREATE SCHEMA IF NOT EXISTS drizzle;
        CREATE TABLE drizzle.__drizzle_migrations (
          id SERIAL PRIMARY KEY,
          hash text NOT NULL,
          created_at bigint NOT NULL
        );
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES ('foreign-app-migration-hash', 9999999999999);

        CREATE TABLE public.ai_conversations (
          id text PRIMARY KEY,
          customer_email text NOT NULL
        );
        CREATE TABLE public.ai_messages (
          id text PRIMARY KEY,
          body text NOT NULL
        );
        INSERT INTO public.ai_conversations (id, customer_email) VALUES ('conv-1', 'buyer@example.com');
      `);

      const manifest = migrationManifest();
      const result = await applyMigrationsWithVerification(db, manifest);
      expect(result.schema).toBe("seoflow");
      expect(result.migrationCount).toBe(manifest.length);

      // Foreign app tables and journal remain completely intact.
      const foreignRows = await db.query<{ customer_email: string }>(
        "SELECT customer_email FROM public.ai_conversations WHERE id = 'conv-1'"
      );
      expect(foreignRows.rows).toEqual([{ customer_email: "buyer@example.com" }]);

      const foreignJournal = await db.query<{ hash: string }>(
        "SELECT hash FROM drizzle.__drizzle_migrations"
      );
      expect(foreignJournal.rows).toEqual([{ hash: "foreign-app-migration-hash" }]);

      // SEOFlow auth tables exist in `seoflow`.
      const seoflowTables = await db.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'seoflow' AND table_name IN ('user', 'session', 'account', 'verification')
          ORDER BY table_name`
      );
      expect(seoflowTables.rows.map((r) => r.table_name)).toEqual(["account", "session", "user", "verification"]);
    } finally {
      await db.close();
    }
  }, 60_000);

  it("recovers cleanly when all application tables in seoflow were dropped while the journal table remained", async () => {
    const db = new PGlite();
    try {
      const manifest = migrationManifest();
      await applyMigrationsWithVerification(db, manifest);

      // Simulate dropping all application tables in `seoflow` while leaving `__drizzle_migrations`.
      const tables = await db.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'seoflow'
            AND table_type = 'BASE TABLE'
            AND table_name NOT IN ('__drizzle_migrations', '__seoflow_migration_lock')`
      );
      for (const row of tables.rows) {
        await db.exec(`DROP TABLE IF EXISTS "seoflow"."${row.table_name}" CASCADE`);
      }
      await db.exec(`
        DROP TYPE IF EXISTS "seoflow"."crawl_status" CASCADE;
        DROP TYPE IF EXISTS "seoflow"."issue_severity" CASCADE;
        DROP TYPE IF EXISTS "seoflow"."organization_role" CASCADE;
        DROP TYPE IF EXISTS "seoflow"."platform_role" CASCADE;
        DROP TYPE IF EXISTS "seoflow"."subscription_status" CASCADE;
      `);

      const recovered = await applyMigrationsWithVerification(db, manifest);
      expect(recovered.schema).toBe("seoflow");
      expect(recovered.migrationCount).toBe(manifest.length);
    } finally {
      await db.close();
    }
  }, 60_000);
});
