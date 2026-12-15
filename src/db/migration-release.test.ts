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

const FIXTURE_TOKEN = ["synthetic", "release", "token"].join("-");
const NEON_POOLED = `postgresql://u:${FIXTURE_TOKEN}@ep-cool-pine-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require`;
const NEON_DIRECT = `postgresql://u:${FIXTURE_TOKEN}@ep-cool-pine-123456.us-east-2.aws.neon.tech/neondb?sslmode=verify-full`;
const NEON_DIRECT_OTHER = `postgresql://u:${FIXTURE_TOKEN}@ep-other-branch-999999.us-east-2.aws.neon.tech/neondb?sslmode=verify-full`;

async function runRelease(env: Partial<NodeJS.ProcessEnv>) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.DATABASE_URL;
  delete cleanEnv.DATABASE_URL_UNPOOLED;
  delete cleanEnv.VERCEL_ENV;
  try {
    const result = await execFileAsync(process.execPath, [scriptPath, "--vercel-release"], {
      cwd: process.cwd(),
      env: { ...cleanEnv, ...env },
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
    const result = await runRelease({ VERCEL_ENV: "preview", DATABASE_URL: "", DATABASE_URL_UNPOOLED: "" });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, skipped: true });
    expect(result.stdout).not.toContain("postgres://");
  });

  it("fails closed with DATABASE_ENV_VAR_MISSING in production when DATABASE_URL_UNPOOLED is absent (no fallback to pooled DATABASE_URL)", async () => {
    const result = await runRelease({
      VERCEL_ENV: "production",
      DATABASE_URL: NEON_POOLED,
      DATABASE_URL_UNPOOLED: ""
    });
    expect(result.code).toBe(2);
    const body = JSON.parse(result.stderr);
    expect(body).toMatchObject({
      ok: false,
      code: "DATABASE_ENV_VAR_MISSING",
      category: "configuration",
      operation: "migration.config"
    });
    expect(body.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.stderr).not.toContain(FIXTURE_TOKEN);
    expect(result.stderr).not.toContain("postgresql://");
  });

  it("fails closed with DATABASE_POOLER_INCOMPATIBLE when DATABASE_URL_UNPOOLED points to a Neon -pooler endpoint", async () => {
    const result = await runRelease({
      VERCEL_ENV: "production",
      DATABASE_URL: NEON_POOLED,
      DATABASE_URL_UNPOOLED: NEON_POOLED
    });
    expect(result.code).toBe(2);
    const body = JSON.parse(result.stderr);
    expect(body).toMatchObject({
      ok: false,
      code: "DATABASE_POOLER_INCOMPATIBLE",
      category: "configuration",
      operation: "migration.config"
    });
    expect(result.stderr).not.toContain(FIXTURE_TOKEN);
  });

  it("fails closed with DATABASE_INVALID_URL when DATABASE_URL_UNPOOLED is malformed", async () => {
    const result = await runRelease({
      VERCEL_ENV: "production",
      DATABASE_URL_UNPOOLED: "not-a-valid-url"
    });
    expect(result.code).toBe(2);
    const body = JSON.parse(result.stderr);
    expect(body).toMatchObject({
      ok: false,
      code: "DATABASE_INVALID_URL",
      category: "configuration"
    });
  });

  it("fails closed with DATABASE_CONFIGURATION_ERROR when DATABASE_URL and DATABASE_URL_UNPOOLED target different Neon endpoints", async () => {
    const result = await runRelease({
      VERCEL_ENV: "production",
      DATABASE_URL: NEON_POOLED,
      DATABASE_URL_UNPOOLED: NEON_DIRECT_OTHER
    });
    expect(result.code).toBe(2);
    const body = JSON.parse(result.stderr);
    expect(body).toMatchObject({
      ok: false,
      code: "DATABASE_CONFIGURATION_ERROR",
      category: "configuration",
      operation: "migration.config"
    });
    expect(result.stderr).not.toContain(FIXTURE_TOKEN);
  });

  it("fails closed when Vercel has not identified the deployment environment", async () => {
    const result = await runRelease({ VERCEL_ENV: "", DATABASE_URL: "", DATABASE_URL_UNPOOLED: "" });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, code: "DATABASE_CONFIGURATION_ERROR" });
  });
});

describe("resolveMigrationConnectionString", () => {
  it("uses DATABASE_URL_UNPOOLED when it targets the same Neon database as DATABASE_URL", () => {
    const resolved = resolveMigrationConnectionString({
      DATABASE_URL: NEON_POOLED,
      DATABASE_URL_UNPOOLED: NEON_DIRECT
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.connectionString).toBe(NEON_DIRECT);
      expect(resolved.source).toBe("unpooled");
    }
  });

  it("fails closed with DATABASE_CONFIGURATION_ERROR when DATABASE_URL_UNPOOLED targets a different Neon database", () => {
    const resolved = resolveMigrationConnectionString({
      DATABASE_URL: NEON_POOLED,
      DATABASE_URL_UNPOOLED: NEON_DIRECT_OTHER
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.code).toBe("DATABASE_CONFIGURATION_ERROR");
    }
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

      const foreignRows = await db.query<{ customer_email: string }>(
        "SELECT customer_email FROM public.ai_conversations WHERE id = 'conv-1'"
      );
      expect(foreignRows.rows).toEqual([{ customer_email: "buyer@example.com" }]);

      const foreignJournal = await db.query<{ hash: string }>(
        "SELECT hash FROM drizzle.__drizzle_migrations"
      );
      expect(foreignJournal.rows).toEqual([{ hash: "foreign-app-migration-hash" }]);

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
