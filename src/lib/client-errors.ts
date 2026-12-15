/**
 * Client-side helpers for rendering authentication errors safely.
 *
 * The auth client returns `error` objects shaped like
 * `{ code, message, category, referenceId?, retryable?, action?, title?, status }`
 * (both the structured `{ success:false, error:{…} }` body and the legacy flat
 * body are understood), or throws for network/timeout failures.
 *
 * This module converts any of those into a safe, user-facing description —
 * never leaking stack traces, SQL or connection details — and preserves the
 * error code, category, action and reference ID issued by the server.
 */

import type { ErrorCategory } from "./errors";

export type ClientAuthError = {
  message: string;
  referenceId?: string;
  code?: string;
  category?: ErrorCategory | string;
  action?: string;
  title?: string;
  retryable?: boolean;
  tone?: "error" | "warning" | "info";
};

const REFERENCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL_LOOKING_PATTERN =
  /(relation|column|syntax error|postgres|node-postgres|sqlstate|pg_|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|at\s+[\w.]+\s+\(|stack trace|duplicate key)/i;

function looksInternal(message: string): boolean {
  return INTERNAL_LOOKING_PATTERN.test(message) || message.length > 300;
}

/**
 * Title/action/tone per known error code. The server supplies `action` too;
 * these defaults keep the UI meaningful when a response is incomplete or came
 * from an older deployment.
 */
const CODE_PRESENTATION: Record<
  string,
  { title: string; action?: string; tone: "error" | "warning" | "info" }
> = {
  DATABASE_CONNECTION_ERROR: {
    title: "Database connection failed",
    action: "Please try again later. If this continues, contact support and provide the reference ID.",
    tone: "error"
  },
  DATABASE_ENV_VAR_MISSING: {
    title: "Database configuration incomplete",
    action: "An administrator must configure the required database environment variable for this deployment.",
    tone: "error"
  },
  DATABASE_INVALID_URL: {
    title: "Database configuration invalid",
    action: "An administrator must fix the database connection string for this deployment.",
    tone: "error"
  },
  DATABASE_DNS_ERROR: {
    title: "Database host unreachable",
    action: "An administrator must verify the database hostname and DNS settings. Please try again shortly.",
    tone: "error"
  },
  DATABASE_SSL_ERROR: {
    title: "Database secure connection failed",
    action: "An administrator must verify the PostgreSQL TLS/SSL certificate settings.",
    tone: "error"
  },
  DATABASE_PROTOCOL_ERROR: {
    title: "Database protocol error",
    action: "An administrator must review PostgreSQL protocol compatibility and connection settings.",
    tone: "error"
  },
  DATABASE_POOLER_INCOMPATIBLE: {
    title: "Database pooler configuration issue",
    action: "An administrator must verify pooled vs. direct database connection settings.",
    tone: "error"
  },
  DATABASE_MIGRATION_HISTORY_MISSING: {
    title: "Database migrations not initialized",
    action: "An administrator must run database migrations against the direct database connection.",
    tone: "error"
  },
  DATABASE_MIGRATION_ERROR: {
    title: "Database upgrade incomplete",
    action: "An administrator must review and apply the pending database migrations.",
    tone: "error"
  },
  DATABASE_TIMEOUT_ERROR: {
    title: "The database is taking too long",
    action: "Please try again in a few moments.",
    tone: "warning"
  },
  DATABASE_CONNECTION_TIMEOUT: {
    title: "The database is taking too long",
    action: "Please try again in a few moments.",
    tone: "warning"
  },
  DATABASE_POOL_EXHAUSTED: {
    title: "The database is busy",
    action: "Please try again in a few moments.",
    tone: "warning"
  },
  DATABASE_TABLE_MISSING: {
    title: "Database setup is incomplete",
    action: "An administrator must apply the pending database migrations. Nothing about your account is wrong.",
    tone: "error"
  },
  DATABASE_COLUMN_MISSING: {
    title: "Database setup is out of date",
    action: "An administrator must apply the pending database migrations.",
    tone: "error"
  },
  DATABASE_SCHEMA_ERROR: {
    title: "Database schema mismatch",
    action: "An administrator must verify the database schema and migration history.",
    tone: "error"
  },
  DATABASE_AUTHENTICATION_ERROR: {
    title: "Database credentials rejected",
    action: "An administrator must verify the database credentials and permissions.",
    tone: "error"
  },
  DATABASE_PERMISSION_ERROR: {
    title: "Database permission denied",
    action: "An administrator must review the database role permissions.",
    tone: "error"
  },
  DATABASE_CONFIGURATION_ERROR: {
    title: "Database configuration incomplete",
    action: "An administrator must review this deployment's database configuration.",
    tone: "error"
  },
  DATABASE_QUERY_ERROR: {
    title: "A database operation failed",
    action: "Please try again. If the problem continues, contact support with the reference ID.",
    tone: "error"
  },
  DATABASE_CONSTRAINT_ERROR: {
    title: "That change conflicts with existing data",
    action: "Reload the page and try again.",
    tone: "warning"
  },
  ORM_QUERY_ERROR: {
    title: "A database query failed",
    action: "Please try again. If the problem continues, contact support with the reference ID.",
    tone: "error"
  },
  ORM_CONFIGURATION_ERROR: {
    title: "Data layer misconfigured",
    action: "An administrator must review the deployment configuration.",
    tone: "error"
  },
  AUTH_SECRET_MISSING: {
    title: "Sign-in is not configured",
    action: "An administrator must configure the authentication environment variables. Do not reset your password.",
    tone: "error"
  },
  AUTH_SECRET_INVALID: {
    title: "Sign-in configuration is invalid",
    action: "An administrator must correct the production authentication configuration. Do not reset your password.",
    tone: "error"
  },
  AUTH_ENVIRONMENT_MISSING: {
    title: "Deployment configuration incomplete",
    action: "An administrator must complete the authentication environment configuration.",
    tone: "error"
  },
  AUTH_CONFIGURATION_ERROR: {
    title: "Authentication service misconfigured",
    action: "An administrator must review the deployment configuration. Do not reset your password.",
    tone: "error"
  },
  AUTH_PASSWORD_HASH_ERROR: {
    title: "Unable to process your password",
    action: "Please try again. If the problem continues, contact support and share the reference ID.",
    tone: "error"
  },
  AUTH_PASSWORD_VERIFY_ERROR: {
    title: "Unable to verify your password",
    action: "Please try again. If the problem continues, contact support and share the reference ID.",
    tone: "error"
  },
  AUTH_SESSION_CREATE_ERROR: {
    title: "Signed in, but no session created",
    action: "Your email and password were accepted — please try signing in again.",
    tone: "error"
  },
  AUTH_SESSION_LOOKUP_ERROR: {
    title: "Session could not be loaded",
    action: "Please sign in again.",
    tone: "error"
  },
  AUTH_SESSION_INVALID: { title: "Session expired", action: "Sign in again to continue.", tone: "warning" },
  AUTH_SESSION_ERROR: { title: "Session problem", action: "Please sign in again.", tone: "error" },
  AUTH_EMAIL_NOT_VERIFIED: {
    title: "Email address not verified",
    action: "Open the verification link in your inbox, or request a new one.",
    tone: "warning"
  },
  EMAIL_NOT_VERIFIED: {
    title: "Email address not verified",
    action: "Open the verification link in your inbox, or request a new one.",
    tone: "warning"
  },
  AUTH_INVALID_CREDENTIALS: {
    title: "Sign-in failed",
    action: "Check your email and password, or use “Forgot password?”.",
    tone: "warning"
  },
  INVALID_EMAIL_OR_PASSWORD: {
    title: "Sign-in failed",
    action: "Check your email and password, or use “Forgot password?”.",
    tone: "warning"
  },
  AUTH_VALIDATION_ERROR: { title: "Check the form", action: "Correct the highlighted fields and try again.", tone: "warning" },
  VALIDATION_ERROR: { title: "Check the form", action: "Correct the highlighted fields and try again.", tone: "warning" },
  INVALID_OR_EXPIRED_TOKEN: {
    title: "This link has expired",
    action: "Request a new verification or password reset email.",
    tone: "warning"
  },
  AUTH_RATE_LIMITED: {
    title: "Too many attempts",
    action: "Wait a few minutes before trying again.",
    tone: "warning"
  },
  RATE_LIMITED: { title: "Too many attempts", action: "Wait a few minutes before trying again.", tone: "warning" },
  EMAIL_DELIVERY_ERROR: {
    title: "We couldn't send the email",
    action: "Please try again in a few minutes. If it still does not arrive, contact support.",
    tone: "error"
  },
  GOOGLE_OAUTH_CONFIGURATION_ERROR: {
    title: "Google sign-in is not configured",
    action: "An administrator must review the OAuth credentials. Use your email and password for now.",
    tone: "error"
  },
  OAUTH_NOT_CONFIGURED: {
    title: "Google sign-in is not configured",
    action: "Use your email and password to sign in for now.",
    tone: "error"
  },
  GOOGLE_OAUTH_ERROR: {
    title: "Google sign-in failed",
    action: "Please try again, or sign in with your email and password.",
    tone: "error"
  },
  AUTH_OAUTH_ERROR: {
    title: "Google sign-in failed",
    action: "Please try again, or sign in with your email and password.",
    tone: "error"
  },
  AUTH_VERIFICATION_ERROR: {
    title: "Email verification failed",
    action: "Request a new verification link, or contact support with the reference ID.",
    tone: "error"
  },
  AUTH_PASSWORD_RESET_ERROR: {
    title: "Password reset failed",
    action: "Request a new reset link, or contact support with the reference ID.",
    tone: "error"
  },
  AUTH_INTERNAL_ERROR: {
    title: "Unexpected authentication error",
    action: "Please try again shortly. If it continues, contact support with the reference ID.",
    tone: "error"
  },
  INTERNAL_ERROR: {
    title: "Unexpected error",
    action: "Please try again shortly. If it continues, contact support with the reference ID.",
    tone: "error"
  }
};

export type DescribeAuthErrorOptions = {
  /** Override the derived title. */
  title?: string;
  /** Override the server-provided / catalogue action. */
  action?: string;
};

/**
 * Convert any auth client failure into a safe, presentable description.
 * The server message is used when it is safe; otherwise `fallback` is used.
 */
export function describeAuthError(
  error: unknown,
  fallback: string,
  options: DescribeAuthErrorOptions = {}
): ClientAuthError {
  const shape = (error ?? {}) as {
    message?: unknown;
    code?: unknown;
    category?: unknown;
    referenceId?: unknown;
    retryable?: unknown;
    action?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };

  const status =
    typeof shape.status === "number"
      ? shape.status
      : typeof shape.statusCode === "number"
        ? shape.statusCode
        : undefined;

  const code = typeof shape.code === "string" && shape.code.trim().length > 0 ? shape.code.trim() : undefined;
  const presentation = code ? CODE_PRESENTATION[code] : undefined;

  const serverMessage =
    typeof shape.message === "string" && shape.message.trim().length > 0 ? shape.message.trim() : null;

  let message = serverMessage ?? fallback;
  if (status !== undefined && status >= 500) {
    message = serverMessage && !looksInternal(serverMessage) ? serverMessage : fallback;
  } else if (serverMessage && looksInternal(serverMessage)) {
    message = fallback;
  }

  const referenceId =
    typeof shape.referenceId === "string" && REFERENCE_ID_PATTERN.test(shape.referenceId)
      ? shape.referenceId
      : undefined;

  const category = typeof shape.category === "string" ? shape.category : undefined;

  const action =
    options.action ??
    (typeof shape.action === "string" && shape.action.trim().length > 0 && !looksInternal(shape.action)
      ? shape.action
      : presentation?.action);

  const result: ClientAuthError = {
    message,
    ...(code ? { code } : {}),
    ...(category ? { category } : {}),
    ...(referenceId ? { referenceId } : {}),
    ...(typeof shape.retryable === "boolean" ? { retryable: shape.retryable } : {}),
    ...(options.title ?? presentation?.title ? { title: options.title ?? presentation?.title } : {}),
    ...(action ? { action } : {}),
    ...(presentation?.tone ? { tone: presentation.tone } : {})
  };
  return result;
}

/** Build a client error for a local (pre-request) validation failure. */
export function fieldValidationError(message: string, field?: string): ClientAuthError {
  return {
    message,
    title: field ? "Check this field" : "Check the form",
    code: "AUTH_VALIDATION_ERROR",
    category: "validation",
    action: "Correct the highlighted field and submit again.",
    retryable: true,
    tone: "warning"
  };
}

export class TimeoutError extends Error {
  constructor(message = "The request timed out") {
    super(message);
    this.name = "TimeoutError";
  }
}

export function isTimeoutError(error: unknown): boolean {
  return error instanceof TimeoutError || (error instanceof Error && error.name === "TimeoutError");
}

/** Race a promise against a timeout. The underlying work is not cancelled. */
export async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimeoutError()), milliseconds);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const AUTH_REQUEST_TIMEOUT_MS = 20_000;
