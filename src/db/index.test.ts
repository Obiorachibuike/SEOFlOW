import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { poolInstances, MockPool } = vi.hoisted(() => {
  const poolInstances: Array<Record<string, unknown>> = [];
  class MockPool {
    static nextQueryError: Error & { code?: string } | null = null;
    static nextQueryResult: unknown = { rows: [{ "?column?": 1 }], rowCount: 1 };
    config: Record<string, unknown>;
    totalCount = 2;
    idleCount = 1;
    waitingCount = 0;
    options: Record<string, unknown>;
    handlers = new Map<string, (...args: unknown[]) => void>();
    ended = false;

    constructor(config: Record<string, unknown>) {
      this.config = config;
      this.options = config;
      poolInstances.push(this as unknown as Record<string, unknown>);
    }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }
    async query(): Promise<unknown> {
      if (MockPool.nextQueryError) throw MockPool.nextQueryError;
      return MockPool.nextQueryResult;
    }
    async connect() {
      return { query: this.query.bind(this), release: vi.fn() };
    }
    async end() {
      this.ended = true;
    }
  }
  return { poolInstances, MockPool };
});

vi.mock("pg", () => ({ Pool: MockPool }));

const ORIGINAL_ENV = { ...process.env };

async function importDb() {
  vi.resetModules();
  return import("./index");
}

beforeEach(() => {
  poolInstances.length = 0;
  MockPool.nextQueryError = null;
  MockPool.nextQueryResult = { rows: [{ "?column?": 1 }], rowCount: 1 };
  process.env = { ...ORIGINAL_ENV } as NodeJS.ProcessEnv;
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_SSL;
  delete process.env.DATABASE_CA_CERT;
  delete process.env.PG_POOL_MAX;
  delete process.env.DATABASE_CONNECTION_TIMEOUT_MS;
  delete (globalThis as Record<string, unknown>).__seoflowPool;
  delete (globalThis as Record<string, unknown>).__seoflowDb;
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.env = { ...ORIGINAL_ENV } as NodeJS.ProcessEnv;
});

describe("resolveDatabaseConfig", () => {
  it("fails with DATABASE_ENV_VAR_MISSING when DATABASE_URL is missing", async () => {
    const { resolveDatabaseConfig } = await importDb();
    const result = resolveDatabaseConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("DATABASE_ENV_VAR_MISSING");
      expect(result.error.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("never silently falls back to DATABASE_URL_UNPOOLED for runtime connections", async () => {
    process.env.DATABASE_URL_UNPOOLED = "postgresql://u:p@ep-direct.us-east-2.aws.neon.tech/neondb?sslmode=verify-full";
    const { resolveDatabaseConfig } = await importDb();
    const result = resolveDatabaseConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("DATABASE_ENV_VAR_MISSING");
  });

  it("fails with DATABASE_INVALID_URL when DATABASE_URL is not a URL", async () => {
    process.env.DATABASE_URL = "not-a-connection-string";
    const { resolveDatabaseConfig } = await importDb();
    const result = resolveDatabaseConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("DATABASE_INVALID_URL");
  });

  it("rejects non-PostgreSQL protocols with DATABASE_INVALID_URL", async () => {
    process.env.DATABASE_URL = "mysql://u:p@localhost:3306/db";
    const { resolveDatabaseConfig } = await importDb();
    const result = resolveDatabaseConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("DATABASE_INVALID_URL");
  });

  it("accepts postgres:// and postgresql:// URLs", async () => {
    for (const value of ["postgres://u:p@localhost:5432/db", "postgresql://u:p@db.internal/db?sslmode=require"]) {
      process.env.DATABASE_URL = value;
      const { resolveDatabaseConfig } = await importDb();
      expect(resolveDatabaseConfig().ok).toBe(true);
    }
  });
});

describe("buildPoolConfig / TLS resolution", () => {
  it("does not force insecure TLS in production by default", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.DATABASE_URL = "postgres://u:p@db.internal:5432/db";
    const { buildPoolConfig } = await importDb();
    const config = buildPoolConfig(process.env.DATABASE_URL);
    expect(config.ssl).toEqual({ rejectUnauthorized: true });
  });

  it("leaves ssl undefined and normalizes sslmode=require to verify-full to prevent pg-connection-string warnings", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.DATABASE_URL = "postgres://u:p@ep-test-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require";
    const { resolveSsl, buildPoolConfig } = await importDb();
    expect(resolveSsl(process.env.DATABASE_URL)).toBeUndefined();
    const config = buildPoolConfig(process.env.DATABASE_URL);
    expect(config.ssl).toBeUndefined();
    expect(new URL(config.connectionString!).searchParams.get("sslmode")).toBe("verify-full");
  });

  it("honors explicit DATABASE_SSL=no-verify as an opt-in escape hatch and strips conflicting URL sslmode", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.DATABASE_SSL = "no-verify";
    process.env.DATABASE_URL = "postgres://u:p@db.internal:5432/db?sslmode=require";
    const { resolveSsl, buildPoolConfig } = await importDb();
    expect(resolveSsl(process.env.DATABASE_URL)).toEqual({ rejectUnauthorized: false });
    const config = buildPoolConfig(process.env.DATABASE_URL);
    expect(config.ssl).toEqual({ rejectUnauthorized: false });
    expect(new URL(config.connectionString!).searchParams.has("sslmode")).toBe(false);
  });

  it("honors DATABASE_SSL=disable for private-network deployments", async () => {
    process.env.DATABASE_SSL = "disable";
    const { resolveSsl } = await importDb();
    expect(resolveSsl("postgres://u:p@localhost:5432/db")).toBe(false);
  });

  it("uses DATABASE_CA_CERT for verified TLS with a private CA and strips conflicting URL sslmode", async () => {
    process.env.DATABASE_CA_CERT = "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----";
    const { resolveSsl, buildPoolConfig } = await importDb();
    expect(resolveSsl("postgres://u:p@db.internal:5432/db?sslmode=require")).toEqual({
      ca: process.env.DATABASE_CA_CERT,
      rejectUnauthorized: true
    });
    const config = buildPoolConfig("postgres://u:p@db.internal:5432/db?sslmode=require");
    expect(config.ssl).toEqual({ ca: process.env.DATABASE_CA_CERT, rejectUnauthorized: true });
    expect(new URL(config.connectionString!).searchParams.has("sslmode")).toBe(false);
  });

  it("applies serverless-friendly pool sizing and omits PgBouncer-incompatible startup parameters", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.DATABASE_URL = "postgres://u:p@ep-test-pooler.us-east-2.aws.neon.tech:5432/neondb?sslmode=verify-full";
    const { buildPoolConfig, SEOFLOW_DB_SCHEMA } = await importDb();
    const config = buildPoolConfig(process.env.DATABASE_URL);
    expect(SEOFLOW_DB_SCHEMA).toBe("seoflow");
    expect(config.max).toBe(3);
    expect(config.connectionTimeoutMillis).toBe(5000);
    expect(config.query_timeout).toBe(15000);
    expect(config.allowExitOnIdle).toBe(true);
    // Must never send `options` or `statement_timeout` in StartupMessage (PgBouncer rejects them with 08P01).
    expect(config.options).toBeUndefined();
    expect(config.statement_timeout).toBeUndefined();
  });

  it("preserves operator URL options in connectionString without injecting startup options", async () => {
    process.env.DATABASE_URL = "postgres://u:p@ep-test-pooler.us-east-2.aws.neon.tech/neondb?options=endpoint%3Dep-test";
    const { buildPoolConfig } = await importDb();
    const config = buildPoolConfig(process.env.DATABASE_URL);
    expect(config.options).toBeUndefined();
    expect(config.statement_timeout).toBeUndefined();
    expect(new URL(config.connectionString!).searchParams.get("options")).toBe("endpoint=ep-test");
  });

  it("validates PG_POOL_MAX and DATABASE_CONNECTION_TIMEOUT_MS overrides", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    process.env.PG_POOL_MAX = "7";
    process.env.DATABASE_CONNECTION_TIMEOUT_MS = "2500";
    const { buildPoolConfig } = await importDb();
    const config = buildPoolConfig(process.env.DATABASE_URL);
    expect(config.max).toBe(7);
    expect(config.connectionTimeoutMillis).toBe(2500);

    process.env.PG_POOL_MAX = "999999";
    process.env.DATABASE_CONNECTION_TIMEOUT_MS = "1";
    const configClamped = buildPoolConfig(process.env.DATABASE_URL);
    expect(configClamped.max).toBe(10); // falls back to development default
    expect(configClamped.connectionTimeoutMillis).toBe(5000);
  });
});

describe("getPool", () => {
  it("throws AppError DATABASE_ENV_VAR_MISSING (not a bare Error) when unconfigured", async () => {
    const { getPool } = await importDb();
    try {
      getPool();
      expect.unreachable("getPool should have thrown");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("DATABASE_ENV_VAR_MISSING");
      expect((error as { referenceId?: string }).referenceId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("creates exactly one shared pool per runtime", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    const { getPool } = await importDb();
    const first = getPool();
    const second = getPool();
    expect(first).toBe(second);
    expect(poolInstances).toHaveLength(1);
  });
});

describe("checkDatabaseHealth", () => {
  it("returns ok with latency when the database answers SELECT 1", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    const { checkDatabaseHealth } = await importDb();
    const result = await checkDatabaseHealth();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("returns DATABASE_CONNECTION_ERROR when the database is unreachable", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    MockPool.nextQueryError = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const { checkDatabaseHealth } = await importDb();
    const result = await checkDatabaseHealth();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("DATABASE_CONNECTION_ERROR");
      expect(result.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("returns DATABASE_TABLE_MISSING when auth tables are missing", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    MockPool.nextQueryError = Object.assign(new Error('relation "user" does not exist'), { code: "42P01" });
    const { checkDatabaseHealth } = await importDb();
    const result = await checkDatabaseHealth();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("DATABASE_TABLE_MISSING");
  });

  it("never throws when the pool itself cannot be created", async () => {
    delete process.env.DATABASE_URL;
    const { checkDatabaseHealth } = await importDb();
    const result = await checkDatabaseHealth();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("DATABASE_ENV_VAR_MISSING");
  });
});

describe("checkAuthSchema", () => {
  it("reports missing tables and columns by name", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    MockPool.nextQueryResult = {
      rows: [
        { table_name: "user", column_name: "id" },
        { table_name: "user", column_name: "name" },
        { table_name: "user", column_name: "email" }
        // everything else missing
      ],
      rowCount: 3
    };
    const { checkAuthSchema } = await importDb();
    const result = await checkAuthSchema();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.missingTables).toEqual(expect.arrayContaining(["session", "account", "verification"]));
      expect(result.missingColumns).toEqual(
        expect.arrayContaining([
          { table: "user", column: "email_verified" },
          { table: "user", column: "created_at" }
        ])
      );
      expect(result.code).toBe("DATABASE_TABLE_MISSING");
      expect(result.migrationRequired).toBe(true);
      expect(result.action).toMatch(/db:migrate/);
      expect(result.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("keeps catalog permission failures separate from missing schema objects", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    MockPool.nextQueryError = Object.assign(new Error("permission denied for schema public"), { code: "42501" });
    const { checkAuthSchema } = await importDb();
    const result = await checkAuthSchema();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("DATABASE_PERMISSION_ERROR");
      expect(result.migrationRequired).toBe(false);
      expect(result.missingTables).toEqual([]);
    }
  });

  it("passes when every required table and column exists", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    const { REQUIRED_AUTH_COLUMNS } = await importDb();
    MockPool.nextQueryResult = {
      rows: Object.entries(REQUIRED_AUTH_COLUMNS).flatMap(([table, columns]) =>
        columns.map((column) => ({ table_name: table, column_name: column }))
      ),
      rowCount: 24
    };
    const { checkAuthSchema } = await importDb();
    const result = await checkAuthSchema();
    expect(result.ok).toBe(true);
  });
});

describe("closeDatabaseConnection", () => {
  it("ends the shared pool and resets the singleton", async () => {
    process.env.DATABASE_URL = "postgres://u:p@localhost:5432/db";
    const { getPool, closeDatabaseConnection } = await importDb();
    const first = getPool();
    await closeDatabaseConnection();
    expect((first as unknown as { ended: boolean }).ended).toBe(true);
    const second = getPool();
    expect(second).not.toBe(first);
  });
});
