import { describe, expect, it } from "vitest";
import {
  buildMigrationClientConfig,
  buildVerificationPoolConfig,
  canonicalNeonHost,
  classifyDatabaseFailure,
  comparePooledAndDirectTargets,
  parseDatabaseUrl,
  prepareConnectionUrlAndSsl,
  resolveMigrationDatabaseUrl,
  resolveRuntimeDatabaseUrl,
  resolveVerificationDatabaseUrl
} from "./connection-utils.mjs";

const NEON_POOLED = "postgresql://u:p@ep-cool-pine-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require";
const NEON_DIRECT = "postgresql://u:p@ep-cool-pine-123456.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require";
const NEON_OTHER_DIRECT = "postgresql://u:p@ep-other-branch-999999.us-east-2.aws.neon.tech/neondb?sslmode=verify-full";
const LOCAL_DIRECT = "postgres://u:p@localhost:5432/seoflow";

const makeError = (code: string, message = "pg error") => Object.assign(new Error(message), { code });

describe("parseDatabaseUrl & pooler detection", () => {
  it("identifies Neon pooled (-pooler) vs Neon direct endpoints", () => {
    const pooled = parseDatabaseUrl(NEON_POOLED, "DATABASE_URL");
    expect(pooled.ok).toBe(true);
    if (pooled.ok) {
      expect(pooled.meta.isNeon).toBe(true);
      expect(pooled.meta.isPooled).toBe(true);
      expect(pooled.meta.hostKind).toBe("neon-pooled");
      expect(canonicalNeonHost(pooled.parsed.hostname)).toBe("ep-cool-pine-123456.us-east-2.aws.neon.tech");
    }

    const direct = parseDatabaseUrl(NEON_DIRECT, "DATABASE_URL_UNPOOLED");
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      expect(direct.meta.isNeon).toBe(true);
      expect(direct.meta.isPooled).toBe(false);
      expect(direct.meta.hostKind).toBe("neon-direct");
      expect(canonicalNeonHost(direct.parsed.hostname)).toBe("ep-cool-pine-123456.us-east-2.aws.neon.tech");
    }
  });

  it("detects non-Neon PgBouncer endpoints (port 6432, pgbouncer param, pooler host)", () => {
    for (const url of [
      "postgres://u:p@db.example.com:6432/app",
      "postgres://u:p@db.example.com:5432/app?pgbouncer=true",
      "postgres://u:p@aws-0-us-east-1.pooler.supabase.com:5432/postgres"
    ]) {
      const parsed = parseDatabaseUrl(url);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.meta.isPooled).toBe(true);
    }
    const local = parseDatabaseUrl(LOCAL_DIRECT);
    expect(local.ok).toBe(true);
    if (local.ok) expect(local.meta.isPooled).toBe(false);
  });

  it("returns DATABASE_ENV_VAR_MISSING when empty and DATABASE_INVALID_URL when malformed", () => {
    const missing = parseDatabaseUrl("", "DATABASE_URL");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("DATABASE_ENV_VAR_MISSING");

    for (const invalid of ["not-a-url", "mysql://u:p@localhost:3306/db", "postgres:///only-path"]) {
      const result = parseDatabaseUrl(invalid, "DATABASE_URL");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("DATABASE_INVALID_URL");
    }
  });
});

describe("pooled vs direct resolution", () => {
  it("runtime never falls back to DATABASE_URL_UNPOOLED", () => {
    const result = resolveRuntimeDatabaseUrl({ DATABASE_URL_UNPOOLED: NEON_DIRECT });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("DATABASE_ENV_VAR_MISSING");
  });

  it("production migrations strictly require DATABASE_URL_UNPOOLED with no silent pooled fallback", () => {
    const prodMissing = resolveMigrationDatabaseUrl({
      NODE_ENV: "production",
      DATABASE_URL: NEON_POOLED
    });
    expect(prodMissing.ok).toBe(false);
    if (!prodMissing.ok) expect(prodMissing.code).toBe("DATABASE_ENV_VAR_MISSING");

    const vercelProdMissing = resolveMigrationDatabaseUrl({
      VERCEL_ENV: "production",
      DATABASE_URL: LOCAL_DIRECT
    });
    expect(vercelProdMissing.ok).toBe(false);
    if (!vercelProdMissing.ok) expect(vercelProdMissing.code).toBe("DATABASE_ENV_VAR_MISSING");
  });

  it("rejects pooled URLs in DATABASE_URL_UNPOOLED with DATABASE_POOLER_INCOMPATIBLE", () => {
    const pooledMigration = resolveMigrationDatabaseUrl({
      NODE_ENV: "production",
      DATABASE_URL_UNPOOLED: NEON_POOLED
    });
    expect(pooledMigration.ok).toBe(false);
    if (!pooledMigration.ok) expect(pooledMigration.code).toBe("DATABASE_POOLER_INCOMPATIBLE");
  });

  it("allows direct local DATABASE_URL fallback only in non-production development", () => {
    const devResolved = resolveMigrationDatabaseUrl({
      NODE_ENV: "development",
      DATABASE_URL: LOCAL_DIRECT
    });
    expect(devResolved.ok).toBe(true);
    if (devResolved.ok) {
      expect(devResolved.envName).toBe("DATABASE_URL");
      expect(devResolved.meta.isPooled).toBe(false);
    }

    // Even in development, a pooled DATABASE_URL is rejected for migrations.
    const devPooled = resolveMigrationDatabaseUrl({
      NODE_ENV: "development",
      DATABASE_URL: NEON_POOLED
    });
    expect(devPooled.ok).toBe(false);
    if (!devPooled.ok) expect(devPooled.code).toBe("DATABASE_POOLER_INCOMPATIBLE");
  });

  it("verifies Neon pooled and direct URLs target the same endpoint and database", () => {
    expect(comparePooledAndDirectTargets(new URL(NEON_POOLED), new URL(NEON_DIRECT)).compatible).toBe(true);
    expect(comparePooledAndDirectTargets(new URL(NEON_POOLED), new URL(NEON_OTHER_DIRECT)).compatible).toBe(false);
    expect(
      comparePooledAndDirectTargets(
        new URL(NEON_POOLED),
        new URL(NEON_DIRECT.replace("/neondb?", "/otherdb?"))
      ).compatible
    ).toBe(false);
  });

  it("verification prefers DATABASE_URL_UNPOOLED and supports pooled DATABASE_URL cleanly", () => {
    const withBoth = resolveVerificationDatabaseUrl({
      DATABASE_URL: NEON_POOLED,
      DATABASE_URL_UNPOOLED: NEON_DIRECT
    });
    expect(withBoth.ok).toBe(true);
    if (withBoth.ok) expect(withBoth.envName).toBe("DATABASE_URL_UNPOOLED");

    const runtimeOnly = resolveVerificationDatabaseUrl({
      DATABASE_URL: NEON_POOLED
    });
    expect(runtimeOnly.ok).toBe(true);
    if (runtimeOnly.ok) expect(runtimeOnly.envName).toBe("DATABASE_URL");
  });
});

describe("SSL normalization & conflict-free configuration", () => {
  it("normalizes aliased sslmode=require/prefer/verify-ca to verify-full without weakening TLS", () => {
    for (const mode of ["require", "prefer", "verify-ca"]) {
      const url = `postgresql://u:p@ep-test.us-east-2.aws.neon.tech/neondb?sslmode=${mode}&channel_binding=require`;
      const prepared = prepareConnectionUrlAndSsl(url, { NODE_ENV: "production" });
      const parsed = new URL(prepared.connectionString);
      expect(parsed.searchParams.get("sslmode")).toBe("verify-full");
      expect(parsed.searchParams.get("channel_binding")).toBe("require");
      expect(prepared.ssl).toBeUndefined();
      expect(prepared.effectiveSslMode).toBe("verify-full");
    }
  });

  it("strips conflicting URL sslmode when DATABASE_CA_CERT or DATABASE_SSL overrides are set", () => {
    const caCert = "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----";
    const withCa = prepareConnectionUrlAndSsl(NEON_DIRECT, { DATABASE_CA_CERT: caCert });
    expect(new URL(withCa.connectionString).searchParams.has("sslmode")).toBe(false);
    expect(withCa.ssl).toEqual({ ca: caCert, rejectUnauthorized: true });

    const withDisable = prepareConnectionUrlAndSsl(NEON_DIRECT, { DATABASE_SSL: "disable" });
    expect(new URL(withDisable.connectionString).searchParams.has("sslmode")).toBe(false);
    expect(withDisable.ssl).toBe(false);

    const withNoVerify = prepareConnectionUrlAndSsl(NEON_DIRECT, { DATABASE_SSL: "no-verify" });
    expect(new URL(withNoVerify.connectionString).searchParams.has("sslmode")).toBe(false);
    expect(withNoVerify.ssl).toEqual({ rejectUnauthorized: false });
  });

  it("defaults to verified TLS (rejectUnauthorized: true) in production when no sslmode is present", () => {
    const prepared = prepareConnectionUrlAndSsl(
      "postgres://u:p@db.internal:5432/app",
      { NODE_ENV: "production" }
    );
    expect(prepared.ssl).toEqual({ rejectUnauthorized: true });
    expect(prepared.effectiveSslMode).toBe("verify-full");
  });

  it("never injects PgBouncer-incompatible options or statement_timeout into migration/verification startup packets", () => {
    const { clientConfig } = buildMigrationClientConfig(NEON_DIRECT, { NODE_ENV: "production" });
    expect("options" in clientConfig).toBe(false);
    expect("statement_timeout" in clientConfig).toBe(false);
    expect(new URL(clientConfig.connectionString!).searchParams.get("sslmode")).toBe("verify-full");

    const { poolConfig } = buildVerificationPoolConfig(NEON_POOLED, { NODE_ENV: "production" });
    expect("options" in poolConfig).toBe(false);
    expect("statement_timeout" in poolConfig).toBe(false);
    expect(new URL(poolConfig.connectionString!).searchParams.get("sslmode")).toBe("verify-full");
  });
});

describe("classifyDatabaseFailure (all 13 diagnostic categories)", () => {
  it("classifies authentication, DNS, network, SSL/TLS, protocol, and pooler failures distinctly", () => {
    const auth = classifyDatabaseFailure(makeError("28P01", "password authentication failed"));
    expect(auth.code).toBe("DATABASE_AUTHENTICATION_ERROR");
    expect(auth.sqlState).toBe("28P01");

    const dns = classifyDatabaseFailure(makeError("ENOTFOUND", "getaddrinfo ENOTFOUND ep-bad.neon.tech"));
    expect(dns.code).toBe("DATABASE_DNS_ERROR");
    expect(dns.driverCode).toBe("ENOTFOUND");
    expect(dns.sqlState).toBeUndefined();

    const network = classifyDatabaseFailure(makeError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.1:5432"));
    expect(network.code).toBe("DATABASE_CONNECTION_ERROR");
    expect(network.driverCode).toBe("ECONNREFUSED");

    const ssl = classifyDatabaseFailure(makeError("DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate"));
    expect(ssl.code).toBe("DATABASE_SSL_ERROR");
    expect(ssl.driverCode).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");

    const pooledParsed = parseDatabaseUrl(NEON_POOLED, "DATABASE_URL");
    const pooler08P01 = classifyDatabaseFailure(
      makeError("08P01", "unsupported startup parameter: statement_timeout"),
      { operation: "migration.connect", meta: pooledParsed.ok ? pooledParsed.meta : undefined }
    );
    expect(pooler08P01.code).toBe("DATABASE_POOLER_INCOMPATIBLE");
    expect(pooler08P01.sqlState).toBe("08P01");

    const protocol08P01 = classifyDatabaseFailure(
      makeError("08P01", "unexpected EOF during wire frame"),
      { operation: "database.query" }
    );
    expect(protocol08P01.code).toBe("DATABASE_PROTOCOL_ERROR");
    expect(protocol08P01.sqlState).toBe("08P01");
  });

  it("distinguishes missing tables, missing migration history, Drizzle migration failures, permissions, and timeouts", () => {
    const tableMissing = classifyDatabaseFailure(makeError("42P01", 'relation "user" does not exist'));
    expect(tableMissing.code).toBe("DATABASE_TABLE_MISSING");
    expect(tableMissing.sqlState).toBe("42P01");

    const historyMissing = classifyDatabaseFailure(
      makeError("42P01", 'relation "drizzle.__drizzle_migrations" does not exist')
    );
    expect(historyMissing.code).toBe("DATABASE_MIGRATION_HISTORY_MISSING");
    expect(historyMissing.sqlState).toBe("42P01");

    const migrationErr = classifyDatabaseFailure(
      makeError("42601", "syntax error at or near CREATE"),
      { operation: "migration.apply", context: "migration" }
    );
    expect(migrationErr.code).toBe("DATABASE_MIGRATION_ERROR");
    expect(migrationErr.sqlState).toBe("42601");

    const permission = classifyDatabaseFailure(makeError("42501", "permission denied for schema drizzle"));
    expect(permission.code).toBe("DATABASE_PERMISSION_ERROR");
    expect(permission.sqlState).toBe("42501");

    const timeout = classifyDatabaseFailure(makeError("57014", "canceling statement due to statement timeout"));
    expect(timeout.code).toBe("DATABASE_TIMEOUT_ERROR");
    expect(timeout.sqlState).toBe("57014");

    const lockTimeout = classifyDatabaseFailure(makeError("55P03", "canceling statement due to lock timeout"));
    expect(lockTimeout.code).toBe("DATABASE_TIMEOUT_ERROR");
    expect(lockTimeout.sqlState).toBe("55P03");
  });

  it("generates unique reference IDs and never leaks secrets in classified output", () => {
    const token = ["synthetic", "test", "credential"].join("-");
    const fixtureUrl = `postgresql://u:${token}@ep-test-pooler.neon.tech/neondb`;
    const classifiedA = classifyDatabaseFailure(makeError("08P01", `unsupported startup parameter on ${fixtureUrl}`));
    const classifiedB = classifyDatabaseFailure(makeError("08P01", `unsupported startup parameter on ${fixtureUrl}`));
    expect(classifiedA.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(classifiedA.referenceId).not.toBe(classifiedB.referenceId);
    expect(JSON.stringify(classifiedA)).not.toContain(token);
    expect(JSON.stringify(classifiedA)).not.toContain("ep-test-pooler");
  });
});
