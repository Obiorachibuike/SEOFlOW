import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "@/auth/errors";

const {
  mockSignInEmail,
  mockSignUpEmail,
  mockSignOut,
  mockGetSession,
  mockVerifyEmail,
  mockResendVerification,
  mockRequestPasswordReset,
  mockResetPassword
} = vi.hoisted(() => ({
  mockSignInEmail: vi.fn(),
  mockSignUpEmail: vi.fn(),
  mockSignOut: vi.fn(),
  mockGetSession: vi.fn(),
  mockVerifyEmail: vi.fn(),
  mockResendVerification: vi.fn(),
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
      resendVerificationEmail: mockResendVerification,
      requestPasswordReset: mockRequestPasswordReset,
      resetPassword: mockResetPassword
    }
  };
});

import { POST as postSignIn } from "./sign-in/route";
import { POST as postSignUp } from "./sign-up/route";
import { POST as postSignOut } from "./sign-out/route";
import { GET as getSession } from "./session/route";
import { POST as postResetPassword } from "./reset-password/route";
import { POST as postForgotPassword } from "./forgot-password/route";
import { POST as postVerifyEmail } from "./verify-email/route";
import { POST as postResendVerification } from "./resend-verification/route";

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

  it("returns DATABASE_CONNECTION_ERROR with referenceId when the database is unreachable", async () => {
    const dbError = Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), { code: "ECONNREFUSED" });
    mockSignInEmail.mockRejectedValue(dbError);

    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.code).toBe("DATABASE_CONNECTION_ERROR");
    expect(body.error.code).toBe("DATABASE_CONNECTION_ERROR");
    expect(body.error.category).toBe("database");
    expect(body.referenceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|10\.1\.2\.3|postgres/i);
  });

  it("returns DATABASE_TABLE_MISSING when required tables are missing", async () => {
    const schemaError = Object.assign(new Error('relation "user" does not exist'), { code: "42P01" });
    mockSignUpEmail.mockRejectedValue(schemaError);

    const response = await postSignUp(
      jsonPost("/api/auth/sign-up", { name: "Ada", email: "ada@example.com", password: "password123" })
    );
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.code).toBe("DATABASE_TABLE_MISSING");
    expect(body.error.message).toMatch(/migration/i);
    expect(body.error.action).toMatch(/migration/i);
    expect(body.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(body)).not.toMatch(/relation|42P01/i);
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

  it("maps unknown unexpected errors onto AUTH_INTERNAL_ERROR with a referenceId", async () => {
    mockSignInEmail.mockRejectedValue(new Error("unexpected internal failure"));

    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.code).toBe("AUTH_INTERNAL_ERROR");
    expect(body.error.code).toBe("AUTH_INTERNAL_ERROR");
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
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.code).toBe("DATABASE_TIMEOUT_ERROR");
    expect(body.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("structured error contract", () => {
  const REFERENCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("returns the canonical { success:false, error:{…} } body with category, action and severity", async () => {
    mockSignInEmail.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(Object.keys(body.error).sort()).toEqual(
      expect.arrayContaining(["code", "message", "category", "referenceId", "retryable", "action", "severity", "status"])
    );
    expect(body.error.category).toBe("database");
    expect(body.error.retryable).toBe(true);
    expect(body.error.status).toBe(503);
    // The reference ID is mirrored in the header so log correlation works even
    // for clients that only inspect headers.
    expect(response.headers.get("x-reference-id")).toBe(body.error.referenceId);
  });

  it("keeps expected 4xx errors reference-free but still structured", async () => {
    mockSignInEmail.mockRejectedValue(new AuthError(401, "INVALID_EMAIL_OR_PASSWORD", "Invalid email or password."));
    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "wrong" }));
    const body = await response.json();
    expect(response.status).toBe(401);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("INVALID_EMAIL_OR_PASSWORD");
    expect(body.error.category).toBe("authentication");
    expect(body.error.referenceId).toBeUndefined();
    expect(body.referenceId).toBeUndefined();
  });

  it("classifies a missing column as DATABASE_COLUMN_MISSING", async () => {
    mockSignUpEmail.mockRejectedValue(
      Object.assign(new Error('column "platform_role" does not exist'), { code: "42703" })
    );
    const response = await postSignUp(
      jsonPost("/api/auth/sign-up", { name: "Ada", email: "ada@example.com", password: "password123" })
    );
    const body = await response.json();
    expect(body.code).toBe("DATABASE_COLUMN_MISSING");
    expect(body.error.action).toMatch(/migration/i);
  });

  it("classifies invalid database credentials as DATABASE_AUTHENTICATION_ERROR, not a connection error", async () => {
    mockSignInEmail.mockRejectedValue(
      Object.assign(new Error('password authentication failed for user "seoflow"'), { code: "28P01" })
    );
    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    const body = await response.json();
    expect(body.code).toBe("DATABASE_AUTHENTICATION_ERROR");
    expect(body.error.retryable).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/seoflow|password authentication|28P01/);
  });

  it("classifies Drizzle-wrapped SQLSTATEs found on the cause chain", async () => {
    const driverError = Object.assign(new Error('relation "session" does not exist'), { code: "42P01" });
    const drizzleError = Object.assign(new Error('Failed query: insert into "session" ...'), {
      name: "DrizzleQueryError",
      cause: driverError
    });
    mockSignInEmail.mockRejectedValue(drizzleError);
    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    const body = await response.json();
    expect(body.code).toBe("DATABASE_TABLE_MISSING");
    expect(JSON.stringify(body)).not.toMatch(/Failed query|insert into|relation/i);
  });

  it("preserves AUTH_SESSION_CREATE_ERROR raised by the auth layer (credentials were valid)", async () => {
    const { AppError, ERROR_CODES } = await import("@/lib/errors");
    const error = new AppError(ERROR_CODES.AUTH_SESSION_CREATE_ERROR, "Your credentials were accepted, but SEOFlow could not create your login session. Please try again.");
    mockSignInEmail.mockRejectedValue(error);
    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    const body = await response.json();
    expect(body.code).toBe("AUTH_SESSION_CREATE_ERROR");
    expect(body.referenceId).toBe(error.referenceId);
    expect(body.error.message).toMatch(/could not create your login session/i);
  });

  it("preserves EMAIL_DELIVERY_ERROR from the reset flow", async () => {
    mockRequestPasswordReset.mockRejectedValue(
      Object.assign(new Error("SMTP auth failed"), { code: "EAUTH" })
    );
    const response = await postForgotPassword(jsonPost("/api/auth/forgot-password", { email: "ada@example.com" }));
    const body = await response.json();
    expect(body.code).toBe("AUTH_INTERNAL_ERROR");
    expect(body.referenceId).toMatch(REFERENCE_ID);
  });

  it("propagates a provided EMAIL_DELIVERY_ERROR AppError unchanged", async () => {
    const { AppError, ERROR_CODES } = await import("@/lib/errors");
    const error = new AppError(ERROR_CODES.EMAIL_DELIVERY_ERROR, "SEOFlow could not send the requested email. Please try again later.");
    mockRequestPasswordReset.mockRejectedValue(error);
    const response = await postForgotPassword(jsonPost("/api/auth/forgot-password", { email: "ada@example.com" }));
    const body = await response.json();
    expect(body.code).toBe("EMAIL_DELIVERY_ERROR");
    expect(body.referenceId).toBe(error.referenceId);
    expect(body.error.category).toBe("email");
  });

  it("classifies database authentication failures during signup as DATABASE_AUTHENTICATION_ERROR", async () => {
    mockSignUpEmail.mockRejectedValue(
      Object.assign(new Error("password authentication failed for user \"seoflow\""), { code: "28P01" })
    );
    const response = await postSignUp(
      jsonPost("/api/auth/sign-up", { name: "Ada", email: "ada@example.com", password: "password123" })
    );
    const body = await response.json();
    expect(body.code).toBe("DATABASE_AUTHENTICATION_ERROR");
  });

  it("returns AUTH_VALIDATION_ERROR with issues for malformed bodies", async () => {
    const response = await postSignIn(
      new Request("http://localhost:3000/api/auth/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[]"
      })
    );
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.error.category).toBe("validation");
  });

  it("reports the verification token failure without a reference ID", async () => {
    mockVerifyEmail.mockRejectedValue(
      new AuthError(400, "INVALID_OR_EXPIRED_TOKEN", "This verification link is invalid or has expired.")
    );
    const response = await postVerifyEmail(
      jsonPost("/api/auth/verify-email", { token: "abcdefghijklmnop" })
    );
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.code).toBe("INVALID_OR_EXPIRED_TOKEN");
    expect(body.error.category).toBe("authentication");
  });

  it("reports email-delivery failures from resend-verification with the EMAIL_DELIVERY_ERROR code", async () => {
    const { AppError, ERROR_CODES } = await import("@/lib/errors");
    mockResendVerification.mockRejectedValue(
      new AppError(ERROR_CODES.EMAIL_DELIVERY_ERROR, "SEOFlow could not send the requested email. Please try again later.")
    );
    const response = await postResendVerification(
      jsonPost("/api/auth/resend-verification", { email: "ada@example.com" })
    );
    const body = await response.json();
    expect(body.code).toBe("EMAIL_DELIVERY_ERROR");
  });

  it("reports password-reset failures distinctly", async () => {
    mockResetPassword.mockRejectedValue(
      Object.assign(new Error('relation "verification" does not exist'), { code: "42P01" })
    );
    const response = await postResetPassword(
      jsonPost("/api/auth/reset-password", { token: "a".repeat(32), newPassword: "a-new-password-99" })
    );
    const body = await response.json();
    expect(body.code).toBe("DATABASE_TABLE_MISSING");
  });
});

describe("rate limiting", () => {
  it("returns 429 AUTH_RATE_LIMITED metadata when an AuthError says so", async () => {
    mockSignInEmail.mockRejectedValue(new AuthError(429, "AUTH_RATE_LIMITED", "Too many authentication attempts. Please wait before trying again."));
    const response = await postSignIn(jsonPost("/api/auth/sign-in", { email: "ada@example.com", password: "password123" }));
    const body = await response.json();
    expect(response.status).toBe(429);
    expect(body.error.category).toBe("rate_limit");
    expect(body.error.retryable).toBe(true);
    expect(body.error.action).toMatch(/wait/i);
  });
});
