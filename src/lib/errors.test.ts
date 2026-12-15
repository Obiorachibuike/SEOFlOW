import { describe, expect, it } from "vitest";
import {
  AppError,
  ERROR_CODES,
  PUBLIC_MESSAGES,
  ERROR_METADATA,
  buildErrorResponseBody,
  classifyAuthError,
  classifyDatabaseError,
  classifyError,
  findPgErrorCode,
  getReferenceId,
  isAppError,
  isDatabaseError,
  toPublicError
} from "./errors";

const pgError = (code: string, message = "pg error") => Object.assign(new Error(message), { code });

describe("classifyDatabaseError", () => {
  it("classifies connection refusal as DATABASE_CONNECTION_ERROR, retryable", () => {
    const error = classifyDatabaseError(pgError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.1:5432"), "test.op");
    expect(error.code).toBe(ERROR_CODES.DATABASE_CONNECTION_ERROR);
    expect(error.retryable).toBe(true);
    expect(error.operation).toBe("test.op");
    expect(error.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("classifies SQLSTATE 0800x/57P0x as DATABASE_CONNECTION_ERROR and preserves sqlState", () => {
    for (const code of ["08000", "08006", "57P03"]) {
      const classified = classifyDatabaseError(pgError(code));
      expect(classified.code).toBe(ERROR_CODES.DATABASE_CONNECTION_ERROR);
      expect(classified.details?.sqlState).toBe(code);
    }
  });

  it("classifies DNS failures distinctly as DATABASE_DNS_ERROR", () => {
    for (const code of ["ENOTFOUND", "EAI_AGAIN"]) {
      const classified = classifyDatabaseError(pgError(code, `getaddrinfo ${code} ep-bad.neon.tech`));
      expect(classified.code).toBe(ERROR_CODES.DATABASE_DNS_ERROR);
      expect(classified.retryable).toBe(true);
      expect(classified.details?.driverCode).toBe(code);
    }
  });

  it("classifies SSL/TLS failures distinctly as DATABASE_SSL_ERROR", () => {
    for (const code of ["DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
      const classified = classifyDatabaseError(pgError(code, "TLS handshake failed"));
      expect(classified.code).toBe(ERROR_CODES.DATABASE_SSL_ERROR);
      expect(classified.retryable).toBe(false);
    }
  });

  it("distinguishes SQLSTATE 08P01 pooler incompatibilities from protocol violations", () => {
    const pooler = classifyDatabaseError(
      pgError("08P01", "unsupported startup parameter: statement_timeout"),
      "database.connect"
    );
    expect(pooler.code).toBe(ERROR_CODES.DATABASE_POOLER_INCOMPATIBLE);
    expect(pooler.details?.sqlState).toBe("08P01");

    const protocol = classifyDatabaseError(
      pgError("08P01", "unexpected wire frame length"),
      "database.query"
    );
    expect(protocol.code).toBe(ERROR_CODES.DATABASE_PROTOCOL_ERROR);
    expect(protocol.details?.sqlState).toBe("08P01");
  });

  it("classifies timeouts (including lock timeout 55P03) as DATABASE_TIMEOUT_ERROR", () => {
    expect(classifyDatabaseError(pgError("ETIMEDOUT")).code).toBe(ERROR_CODES.DATABASE_TIMEOUT_ERROR);
    expect(classifyDatabaseError(pgError("57014")).code).toBe(ERROR_CODES.DATABASE_TIMEOUT_ERROR);
    expect(classifyDatabaseError(pgError("55P03")).code).toBe(ERROR_CODES.DATABASE_TIMEOUT_ERROR);
    expect(classifyDatabaseError(new Error("Connection timed out")).code).toBe(ERROR_CODES.DATABASE_TIMEOUT_ERROR);
    expect(classifyDatabaseError(pgError("ETIMEDOUT")).statusCode).toBe(503);
  });

  it("classifies too_many_connections as DATABASE_POOL_EXHAUSTED", () => {
    expect(classifyDatabaseError(pgError("53300")).code).toBe(ERROR_CODES.DATABASE_POOL_EXHAUSTED);
    expect(classifyDatabaseError(pgError("53400")).code).toBe(ERROR_CODES.DATABASE_POOL_EXHAUSTED);
  });

  it("distinguishes invalid credentials (28P01/28000) from insufficient privilege (42501)", () => {
    for (const code of ["28000", "28P01"]) {
      const error = classifyDatabaseError(pgError(code));
      expect(error.code).toBe(ERROR_CODES.DATABASE_AUTHENTICATION_ERROR);
      expect(error.retryable).toBe(false);
    }
    expect(classifyDatabaseError(pgError("42501")).code).toBe(ERROR_CODES.DATABASE_PERMISSION_ERROR);
    expect(
      classifyDatabaseError(new Error('password authentication failed for user "seoflow"')).code
    ).toBe(ERROR_CODES.DATABASE_AUTHENTICATION_ERROR);
  });

  it("classifies missing database as DATABASE_CONFIGURATION_ERROR", () => {
    expect(classifyDatabaseError(pgError("3D000")).code).toBe(ERROR_CODES.DATABASE_CONFIGURATION_ERROR);
  });

  it("distinguishes missing tables, missing columns, and missing migration history", () => {
    expect(classifyDatabaseError(pgError("42P01", 'relation "user" does not exist')).code).toBe(ERROR_CODES.DATABASE_TABLE_MISSING);
    expect(classifyDatabaseError(pgError("42P01", 'relation "drizzle.__drizzle_migrations" does not exist')).code).toBe(
      ERROR_CODES.DATABASE_MIGRATION_HISTORY_MISSING
    );
    expect(classifyDatabaseError(pgError("42703")).code).toBe(ERROR_CODES.DATABASE_COLUMN_MISSING);
    expect(classifyDatabaseError(new Error('relation "session" does not exist')).code).toBe(ERROR_CODES.DATABASE_TABLE_MISSING);
  });

  it("classifies SchemaMismatchError as DATABASE_SCHEMA_ERROR", () => {
    const mismatch = Object.assign(new Error("Schema mismatch"), { name: "SchemaMismatchError" });
    expect(classifyDatabaseError(mismatch).code).toBe(ERROR_CODES.DATABASE_SCHEMA_ERROR);
  });

  it("classifies constraint violations separately from generic query failures", () => {
    expect(classifyDatabaseError(pgError("23505")).code).toBe(ERROR_CODES.DATABASE_CONSTRAINT_ERROR);
    expect(classifyDatabaseError(pgError("23503")).code).toBe(ERROR_CODES.DATABASE_CONSTRAINT_ERROR);
    expect(classifyDatabaseError(pgError("22P02")).code).toBe(ERROR_CODES.DATABASE_QUERY_ERROR);
  });

  it("reads SQLSTATEs from wrapped Drizzle/driver causes", () => {
    const driver = pgError("42P01", 'relation "verification" does not exist');
    const wrapped = Object.assign(new Error('Failed query: select * from "verification"'), {
      name: "DrizzleQueryError",
      cause: Object.assign(new Error("wrap"), { originalError: driver })
    });
    const classified = classifyDatabaseError(wrapped);
    expect(classified.code).toBe(ERROR_CODES.DATABASE_TABLE_MISSING);
    expect(classified.details?.sqlState).toBe("42P01");
  });

  it("does not mistake Node errno codes (EAUTH) for SQLSTATEs", () => {
    const error = classifyDatabaseError(pgError("EAUTH", "Invalid login: 535 Authentication failed"));
    expect(error.code).toBe(ERROR_CODES.DATABASE_QUERY_ERROR);
  });

  it("preserves reference IDs of pre-classified AppErrors instead of generating new ones", () => {
    const original = classifyDatabaseError(pgError("ECONNREFUSED"), "op");
    const again = classifyDatabaseError(original, "other-op");
    expect(again).toBe(original);
    expect(again.referenceId).toBe(original.referenceId);
  });
});

describe("classifyAuthError", () => {
  it("maps connection failures during auth onto DATABASE_CONNECTION_ERROR (not a generic code)", () => {
    const raw = pgError("ECONNREFUSED");
    const wrapped = classifyAuthError(raw, "auth.signin");
    expect(wrapped.code).toBe(ERROR_CODES.DATABASE_CONNECTION_ERROR);
    expect(wrapped.operation).toBe("auth.signin");
    expect(wrapped.category).toBe("database");
    expect(wrapped.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reports a missing auth table as DATABASE_TABLE_MISSING, preserving the reference ID", () => {
    const dbError = classifyDatabaseError(pgError("42P01", 'relation "user" does not exist'), "db.op");
    const wrapped = classifyAuthError(dbError, "auth.handler", ERROR_CODES.AUTH_DATABASE_ERROR);
    expect(wrapped.code).toBe(ERROR_CODES.DATABASE_TABLE_MISSING);
    expect(wrapped.referenceId).toBe(dbError.referenceId);
    expect(wrapped.action).toMatch(/migration/i);
  });

  it("refines generic schema codes into table/column specifics", () => {
    const generic = new AppError(ERROR_CODES.DATABASE_SCHEMA_ERROR, "x", {
      cause: pgError("42703", 'column "email_verified" does not exist')
    });
    const refined = classifyAuthError(generic, "auth.signup");
    expect(refined.code).toBe(ERROR_CODES.DATABASE_COLUMN_MISSING);
    expect(refined.referenceId).toBe(generic.referenceId);
  });

  it("never downgrades a specific code to a generic fallback", () => {
    const specific = new AppError(ERROR_CODES.AUTH_SECRET_MISSING, "missing secret");
    expect(classifyAuthError(specific, "auth.handler", ERROR_CODES.AUTH_INTERNAL_ERROR).code).toBe(
      ERROR_CODES.AUTH_SECRET_MISSING
    );
  });

  it("keeps non-database AppErrors untouched", () => {
    const emailError = new AppError(ERROR_CODES.EMAIL_DELIVERY_ERROR, "nope", { operation: "auth.email" });
    expect(classifyAuthError(emailError, "auth.handler")).toBe(emailError);
  });

  it("maps unknown non-database failures onto the provided fallback code", () => {
    expect(classifyAuthError(new Error("boom"), "auth.handler", ERROR_CODES.INTERNAL_ERROR).code).toBe(ERROR_CODES.INTERNAL_ERROR);
    expect(classifyAuthError(new Error("boom"), "auth.session", ERROR_CODES.AUTH_SESSION_ERROR).code).toBe(ERROR_CODES.AUTH_SESSION_ERROR);
    expect(classifyAuthError(new Error("boom"), "auth.handler").code).toBe(ERROR_CODES.AUTH_INTERNAL_ERROR);
  });
});

describe("classifyError / toPublicError", () => {
  it("returns AppError instances unchanged", () => {
    const original = new AppError(ERROR_CODES.DATABASE_CONNECTION_ERROR, "public", { operation: "x" });
    expect(classifyError(original, "y")).toBe(original);
  });

  it("produces a public payload without internals", () => {
    const payload = toPublicError(pgError("42P01", 'relation "user" does not exist'), "db.test");
    expect(payload.code).toBe(ERROR_CODES.DATABASE_TABLE_MISSING);
    expect(payload.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(payload)).not.toMatch(/user|relation|sql/i);
  });

  it("never emits SQL or connection strings in public messages", () => {
    for (const code of Object.values(ERROR_CODES)) {
      const message = PUBLIC_MESSAGES[code];
      expect(message).not.toMatch(/postgres:\/\/|postgresql:\/\/|\bSELECT\b|\bINSERT\b|\bDROP\b/i);
    }
  });

  it("keeps every catalogue code complete (category, status, severity, retryable, action)", () => {
    for (const code of Object.values(ERROR_CODES)) {
      const meta = ERROR_METADATA[code];
      expect(meta, code).toBeTruthy();
      expect(typeof meta.category, code).toBe("string");
      expect(meta.statusCode, code).toBeGreaterThanOrEqual(400);
      expect(["info", "warning", "error", "critical"]).toContain(meta.severity);
      expect(typeof meta.retryable, code).toBe("boolean");
      expect(meta.action.length, code).toBeGreaterThan(10);
      expect(PUBLIC_MESSAGES[code].length, code).toBeGreaterThan(10);
    }
  });

  it("is append-only: codes used by earlier releases still resolve", () => {
    for (const legacy of [
      "AUTH_DATABASE_ERROR",
      "AUTH_CONFIGURATION_ERROR",
      "AUTH_SESSION_ERROR",
      "DATABASE_CONNECTION_TIMEOUT",
      "INTERNAL_ERROR"
    ]) {
      expect(ERROR_CODES).toHaveProperty(legacy);
    }
  });

  it("assigns unique reference IDs to distinct failures", () => {
    const ids = new Set(
      Array.from({ length: 32 }, () =>
        toPublicError(pgError("ECONNREFUSED"), "op").referenceId
      )
    );
    expect(ids.size).toBe(32);
  });
});

describe("isDatabaseError", () => {
  it("recognises driver codes and messages", () => {
    expect(isDatabaseError(pgError("ECONNREFUSED"))).toBe(true);
    expect(isDatabaseError(pgError("23505"))).toBe(true);
    expect(isDatabaseError(new Error("Connection timed out"))).toBe(true);
    expect(isDatabaseError(new Error("some unrelated failure"))).toBe(false);
  });

  it("exposes reference IDs only from AppErrors", () => {
    expect(getReferenceId(new Error("x"))).toBeUndefined();
    expect(getReferenceId(new AppError(ERROR_CODES.INTERNAL_ERROR, "x"))).toMatch(/^[0-9a-f-]{36}$/);
    expect(isAppError(new AppError(ERROR_CODES.INTERNAL_ERROR, "x"))).toBe(true);
  });
});

describe("buildErrorResponseBody", () => {
  it("produces the canonical nested body with catalogue metadata", () => {
    const body = buildErrorResponseBody({ code: "DATABASE_TABLE_MISSING", referenceId: "abc" });
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("DATABASE_TABLE_MISSING");
    expect(body.error.category).toBe("database");
    expect(body.error.retryable).toBe(false);
    expect(body.error.severity).toBe("critical");
    expect(body.error.status).toBe(500);
    expect(body.error.action).toMatch(/migration/i);
    expect(body.error.referenceId).toBe("abc");
  });

  it("omits the reference ID for expected client errors", () => {
    const body = buildErrorResponseBody({ code: "INVALID_EMAIL_OR_PASSWORD", status: 401, referenceId: null });
    expect(body.error.referenceId).toBeUndefined();
    expect(body.error.category).toBe("authentication");
    expect(body.error.message).toMatch(/invalid email or password/i);
  });

  it("generates a reference ID when none is supplied", () => {
    const body = buildErrorResponseBody({ code: "DATABASE_QUERY_ERROR" });
    expect(body.error.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("findPgErrorCode", () => {
  it("walks originalError / driverError wrappers", () => {
    const driver = pgError("28P01");
    expect(findPgErrorCode({ driverError: driver })).toBe("28P01");
    expect(findPgErrorCode({ cause: { originalError: driver } })).toBe("28P01");
    expect(findPgErrorCode(new Error("no code"))).toBeUndefined();
  });
});
