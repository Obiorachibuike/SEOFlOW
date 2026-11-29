/**
 * Reference-ID correlation tests.
 *
 * Requirement: the reference ID shown to the user must match the reference ID
 * written to the structured server log, and it must be generated exactly once
 * per unexpected failure (never re-minted by a later layer).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError, ERROR_CODES } from "@/lib/errors";

type LogLine = Record<string, unknown>;

const logs: LogLine[] = [];

vi.mock("@/lib/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logger")>();
  const record = (fields?: LogLine) => {
    if (fields) logs.push(JSON.parse(JSON.stringify(fields)) as LogLine);
  };
  return {
    ...actual,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: (_event: string, fields?: LogLine) => record(fields),
      fatal: vi.fn(),
      child: vi.fn()
    }
  };
});

import { handleAuthRoute } from "./http";

const REFERENCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function failing(operation = "auth.signin") {
  return handleAuthRoute(new Request("http://localhost:3000/api/auth/sign-in", { method: "POST" }), operation, () => {
    throw Object.assign(new Error('relation "user" does not exist'), { code: "42P01" });
  });
}

beforeEach(() => {
  logs.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reference ID propagation", () => {
  it("emits exactly one log entry whose referenceId matches the response body and header", async () => {
    const response = await failing();
    const body = (await response.json()) as {
      success: boolean;
      error: { referenceId: string; code: string; operation?: string };
      referenceId: string;
    };

    expect(response.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.error.referenceId).toMatch(REFERENCE_ID);
    expect(body.referenceId).toBe(body.error.referenceId);
    expect(response.headers.get("x-reference-id")).toBe(body.error.referenceId);

    const matching = logs.filter((entry) => entry.referenceId === body.error.referenceId);
    expect(matching).toHaveLength(1);
    expect(matching[0]).toMatchObject({
      code: "DATABASE_TABLE_MISSING",
      operation: "auth.signin",
      path: "/api/auth/sign-in",
      method: "POST",
      statusCode: 500
    });
  });

  it("records the log event metadata required for investigation", async () => {
    const response = await failing("auth.signup");
    await response.json();
    const [entry] = logs;
    expect(entry).toMatchObject({
      operation: "auth.signup",
      category: "database",
      severity: "critical",
      retryable: false,
      path: "/api/auth/sign-in",
      statusCode: 500,
      pgCode: "42P01"
    });
    expect(entry.requestId).toBeTypeOf("string");
    expect(entry.latencyMs).toBeTypeOf("number");
  });

  it("reuses the reference ID of an error that was already classified lower down", async () => {
    const existing = new AppError(ERROR_CODES.DATABASE_CONNECTION_ERROR, "down");
    const response = await handleAuthRoute(
      new Request("http://localhost:3000/api/auth/session"),
      "auth.session",
      () => {
        throw existing;
      }
    );
    const body = (await response.json()) as { error: { referenceId: string } };
    expect(body.error.referenceId).toBe(existing.referenceId);
    expect(logs.filter((entry) => entry.referenceId === existing.referenceId)).toHaveLength(1);
  });

  it("never logs request bodies, passwords, cookies or tokens", async () => {
    await handleAuthRoute(
      new Request("http://localhost:3000/api/auth/sign-in", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "seoflow_session=secret-session-token",
          authorization: "Bearer secret-diagnostic-key"
        },
        body: JSON.stringify({ email: "ada@example.com", password: "hunter2-hunter2" })
      }),
      "auth.signin",
      () => {
        throw new Error("database exploded with connection string postgres://user:pa55@db:5432/seoflow");
      }
    );

    const serialized = JSON.stringify(logs);
    expect(serialized).not.toMatch(/hunter2/);
    expect(serialized).not.toMatch(/secret-session-token/);
    expect(serialized).not.toMatch(/secret-diagnostic-key/);
    expect(serialized).not.toMatch(/pa55@db/);
    expect(serialized).not.toMatch(/ada@example\.com/);
  });

  it("does not mint a reference ID for expected 4xx outcomes", async () => {
    const { AuthError } = await import("./errors");
    const response = await handleAuthRoute(
      new Request("http://localhost:3000/api/auth/sign-in", { method: "POST" }),
      "auth.signin",
      () => {
        throw new AuthError(401, "INVALID_EMAIL_OR_PASSWORD", "Invalid email or password.");
      }
    );
    const body = (await response.json()) as { error: { referenceId?: string } };
    expect(response.status).toBe(401);
    expect(body.error.referenceId).toBeUndefined();
    expect(logs).toHaveLength(0);
  });
});
