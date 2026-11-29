import { describe, expect, it } from "vitest";
import { describeAuthError, fieldValidationError } from "./client-errors";
import { parseAuthErrorPayload } from "@/auth/client";

const REFERENCE_ID = "108e9014-5cf3-4202-9b5b-9e31d0a9d620";

describe("parseAuthErrorPayload", () => {
  it("reads the structured { success:false, error:{…} } body", () => {
    const parsed = parseAuthErrorPayload(
      {
        success: false,
        error: {
          code: "DATABASE_CONNECTION_ERROR",
          message: "SEOFlow cannot connect to its database.",
          category: "database",
          referenceId: REFERENCE_ID,
          retryable: true,
          action: "Please try again later.",
          severity: "critical",
          status: 503
        }
      },
      503
    );
    expect(parsed).toMatchObject({
      code: "DATABASE_CONNECTION_ERROR",
      message: "SEOFlow cannot connect to its database.",
      category: "database",
      referenceId: REFERENCE_ID,
      retryable: true,
      action: "Please try again later.",
      status: 503
    });
  });

  it("still reads the legacy flat body", () => {
    const parsed = parseAuthErrorPayload(
      { code: "AUTH_DATABASE_ERROR", message: "old shape", referenceId: REFERENCE_ID, retryable: true },
      500
    );
    expect(parsed).toMatchObject({ code: "AUTH_DATABASE_ERROR", message: "old shape", referenceId: REFERENCE_ID });
  });

  it("falls back to a generic message when no message is present", () => {
    expect(parseAuthErrorPayload(null, 500).message).toMatch(/failed/i);
  });
});

describe("describeAuthError", () => {
  it("adds a title, action and tone from the error code catalogue", () => {
    const described = describeAuthError(
      { code: "DATABASE_TABLE_MISSING", message: "A required database table is missing.", status: 500 },
      "fallback"
    );
    expect(described.title).toBe("Database setup is incomplete");
    expect(described.action).toMatch(/migrations/i);
    expect(described.tone).toBe("error");
    expect(described.code).toBe("DATABASE_TABLE_MISSING");
  });

  it("keeps the server's action guidance when provided", () => {
    const described = describeAuthError(
      { code: "DATABASE_TABLE_MISSING", message: "A required database table is missing.", action: "Call the DBA now." },
      "fallback"
    );
    expect(described.action).toBe("Call the DBA now.");
  });

  it("preserves a valid reference ID and drops a malformed one", () => {
    expect(describeAuthError({ message: "boom", referenceId: REFERENCE_ID }, "x").referenceId).toBe(REFERENCE_ID);
    expect(describeAuthError({ message: "boom", referenceId: "not-a-uuid" }, "x").referenceId).toBeUndefined();
  });

  it("replaces internal-looking messages with the safe fallback", () => {
    const described = describeAuthError(
      { message: 'relation "user" does not exist', status: 500 },
      "We couldn't sign you in. Please try again shortly."
    );
    expect(described.message).toBe("We couldn't sign you in. Please try again shortly.");
    expect(described.message).not.toMatch(/relation/i);
  });

  it("keeps a generic authentication failure for invalid credentials (no enumeration)", () => {
    const described = describeAuthError(
      { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password.", status: 401 },
      "Something went wrong."
    );
    expect(described.message).toBe("Invalid email or password.");
    expect(described.title).toBe("Sign-in failed");
    expect(described.message).not.toMatch(/no account|not found|exists/i);
  });

  it("marks configuration failures as requiring administrator intervention", () => {
    const described = describeAuthError(
      { code: "AUTH_SECRET_MISSING", message: "The authentication signing key is missing.", status: 500 },
      "fallback"
    );
    expect(described.action).toMatch(/administrator/i);
    expect(described.action).toMatch(/do not reset your password/i);
  });

  it("does not trust a server action that looks like internals", () => {
    const described = describeAuthError(
      {
        code: "DATABASE_QUERY_ERROR",
        message: "A database operation failed.",
        action: 'ERROR: syntax error at or near "SELECT"'
      },
      "fallback"
    );
    expect(described.action).not.toMatch(/SELECT|syntax error/i);
  });
});

describe("fieldValidationError", () => {
  it("builds a validation error tied to the catalogue", () => {
    const error = fieldValidationError("Please enter a valid email address.");
    expect(error.code).toBe("AUTH_VALIDATION_ERROR");
    expect(error.category).toBe("validation");
    expect(error.title).toBe("Check the form");
  });
});
