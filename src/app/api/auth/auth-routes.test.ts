import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "@/auth/errors";

const {
  mockSignInEmail,
  mockSignUpEmail,
  mockSignOut,
  mockGetSession,
  mockVerifyEmail,
  mockRequestPasswordReset,
  mockResetPassword
} = vi.hoisted(() => ({
  mockSignInEmail: vi.fn(),
  mockSignUpEmail: vi.fn(),
  mockSignOut: vi.fn(),
  mockGetSession: vi.fn(),
  mockVerifyEmail: vi.fn(),
  mockRequestPasswordReset: vi.fn(),
  mockResetPassword: vi.fn()
}));

vi.mock("@/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/auth")>();
  return {
    ...actual,
    auth: {
      signInEmail: mockSignInEmail,
      signUpEmail: mockSignUpEmail,
      signOut: mockSignOut,
      getSession: mockGetSession,
      verifyEmail: mockVerifyEmail,
      requestPasswordReset: mockRequestPasswordReset,
      resetPassword: mockResetPassword
    }
  };
});

import { POST as postSignIn } from "./sign-in/route";
import { POST as postSignUp } from "./sign-up/route";
import { POST as postSignOut } from "./sign-out/route";
import { GET as getSession } from "./session/route";

const jsonPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("standard auth API routes", () => {
  it("sets an HttpOnly session cookie on successful sign-in", async () => {
    mockSignInEmail.mockResolvedValue({
      user: { id: "u1", name: "Ada", email: "ada@example.com", emailVerified: true },
      session: { id: "s1", expiresAt: new Date(Date.now() + 60_000) },
      sessionToken: "raw-session-token-123"
    });

    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("seoflow_session=raw-session-token-123");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    const body = await response.json();
    expect(body.user.email).toBe("ada@example.com");
  });

  it("returns expected 4xx AuthErrors cleanly without injecting a referenceId", async () => {
    mockSignInEmail.mockRejectedValue(new AuthError(401, "INVALID_EMAIL_OR_PASSWORD", "Invalid email or password."));

    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "wrong" }));
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.code).toBe("INVALID_EMAIL_OR_PASSWORD");
    expect(body.referenceId).toBeUndefined();
  });

  it("rejects cross-origin POST requests with 403 INVALID_ORIGIN", async () => {
    const response = await postSignIn(
      jsonPost(
        "/api/auth/sign-in",
        { email: "ada@example.com", password: "password123" },
        { origin: "https://evil.example.com" }
      )
    );
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.code).toBe("INVALID_ORIGIN");
    expect(mockSignInEmail).not.toHaveBeenCalled();
  });

  it("returns AUTH_DATABASE_ERROR with referenceId when the database is unreachable", async () => {
    const dbError = Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), { code: "ECONNREFUSED" });
    mockSignInEmail.mockRejectedValue(dbError);

    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.code).toBe("AUTH_DATABASE_ERROR");
    expect(body.referenceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|10\.1\.2\.3|postgres/i);
  });

  it("returns AUTH_DATABASE_ERROR when required tables are missing", async () => {
    const schemaError = Object.assign(new Error('relation "user" does not exist'), { code: "42P01" });
    mockSignUpEmail.mockRejectedValue(schemaError);

    const response = await postSignUp(
      jsonPost("/api/auth/sign-up", { name: "Ada", email: "ada@example.com", password: "password123" })
    );
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.code).toBe("AUTH_DATABASE_ERROR");
    expect(body.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("preserves the referenceId of pre-classified AppErrors", async () => {
    const { AppError, ERROR_CODES } = await import("@/lib/errors");
    const appError = new AppError(ERROR_CODES.DATABASE_POOL_EXHAUSTED, "pool busy", { operation: "test" });
    mockSignInEmail.mockRejectedValue(appError);

    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    const body = await response.json();
    expect(body.referenceId).toBe(appError.referenceId);
    expect(body.code).toBe("DATABASE_POOL_EXHAUSTED");
  });

  it("maps unknown unexpected errors onto INTERNAL_ERROR with a referenceId", async () => {
    mockSignInEmail.mockRejectedValue(new Error("unexpected internal failure"));

    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(body.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(body)).not.toMatch(/unexpected internal failure/i);
  });

  it("clears the session cookie on sign-out", async () => {
    mockSignOut.mockResolvedValue({ status: true });
    const response = await postSignOut(new Request("http://localhost:3000/api/auth/sign-out", { method: "POST" }));
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("seoflow_session=");
    expect(cookie).toContain("Max-Age=0");
  });

  it("rejects non-object JSON bodies with 400 VALIDATION_ERROR", async () => {
    const response = await postSignIn(
      new Request("http://localhost:3000/api/auth/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null"
      })
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(mockSignInEmail).not.toHaveBeenCalled();
  });

  it("handles database timeouts on GET /api/auth/session", async () => {
    mockGetSession.mockRejectedValue(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
    const response = await getSession(new Request("http://localhost:3000/api/auth/session"));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.code).toBe("AUTH_DATABASE_ERROR");
    expect(body.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
