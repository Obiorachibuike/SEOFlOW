/**
 * Centralized error taxonomy, classification and public error payloads for
 * SEOFlow authentication and database operations.
 *
 * Every error carries:
 *   1. A stable, machine-readable code.
 *   2. A safe, human-readable message (never SQL, credentials or stack traces).
 *   3. An HTTP status, category, severity and retryability flag.
 *   4. Safe, actionable troubleshooting guidance (`action`).
 *   5. A unique reference ID (UUID) that is also written to the structured log.
 *
 * Reference IDs are generated once per failure and preserved when an error is
 * rethrown or re-wrapped, so a single ID always traces to exactly one log
 * event.
 *
 * Classification is evidence-based: PostgreSQL SQLSTATEs and Node driver codes
 * are read from the error and its `cause` chain (Drizzle and `pg` both wrap
 * errors), so a missing table is reported as DATABASE_TABLE_MISSING rather than
 * being collapsed into a generic "database error".
 */

import { randomUUID } from "node:crypto";
import {
  PG_DNS_CODES,
  PG_SSL_CODES,
  PG_PROTOCOL_CODES,
  PG_POOLER_INCOMPATIBLE_SQLSTATES,
  classifyDatabaseFailure,
  collectErrorCauseChain,
  extractErrorCodes,
  isDrizzleErrorChain,
  isSqlState as isSqlStateCode
} from "@/db/connection-utils.mjs";

export const ERROR_CODES = {
  // --- Database: configuration / connectivity / availability ---
  DATABASE_CONFIGURATION_ERROR: "DATABASE_CONFIGURATION_ERROR",
  DATABASE_ENV_VAR_MISSING: "DATABASE_ENV_VAR_MISSING",
  DATABASE_INVALID_URL: "DATABASE_INVALID_URL",
  DATABASE_CONNECTION_ERROR: "DATABASE_CONNECTION_ERROR",
  DATABASE_DNS_ERROR: "DATABASE_DNS_ERROR",
  DATABASE_SSL_ERROR: "DATABASE_SSL_ERROR",
  DATABASE_PROTOCOL_ERROR: "DATABASE_PROTOCOL_ERROR",
  DATABASE_POOLER_INCOMPATIBLE: "DATABASE_POOLER_INCOMPATIBLE",
  DATABASE_CONNECTION_TIMEOUT: "DATABASE_CONNECTION_TIMEOUT",
  DATABASE_TIMEOUT_ERROR: "DATABASE_TIMEOUT_ERROR",
  DATABASE_POOL_EXHAUSTED: "DATABASE_POOL_EXHAUSTED",
  DATABASE_AUTHENTICATION_ERROR: "DATABASE_AUTHENTICATION_ERROR",
  DATABASE_PERMISSION_ERROR: "DATABASE_PERMISSION_ERROR",
  // --- Database: schema / queries ---
  DATABASE_TABLE_MISSING: "DATABASE_TABLE_MISSING",
  DATABASE_COLUMN_MISSING: "DATABASE_COLUMN_MISSING",
  DATABASE_SCHEMA_ERROR: "DATABASE_SCHEMA_ERROR",
  DATABASE_CONSTRAINT_ERROR: "DATABASE_CONSTRAINT_ERROR",
  DATABASE_QUERY_ERROR: "DATABASE_QUERY_ERROR",
  DATABASE_MIGRATION_ERROR: "DATABASE_MIGRATION_ERROR",
  DATABASE_MIGRATION_HISTORY_MISSING: "DATABASE_MIGRATION_HISTORY_MISSING",
  // --- ORM (Drizzle) ---
  ORM_QUERY_ERROR: "ORM_QUERY_ERROR",
  ORM_CONFIGURATION_ERROR: "ORM_CONFIGURATION_ERROR",
  // --- Authentication: configuration ---
  AUTH_CONFIGURATION_ERROR: "AUTH_CONFIGURATION_ERROR",
  AUTH_ENVIRONMENT_MISSING: "AUTH_ENVIRONMENT_MISSING",
  AUTH_SECRET_MISSING: "AUTH_SECRET_MISSING",
  AUTH_SECRET_INVALID: "AUTH_SECRET_INVALID",
  // --- Authentication: credentials / sessions ---
  AUTH_INVALID_CREDENTIALS: "AUTH_INVALID_CREDENTIALS",
  AUTH_EMAIL_NOT_VERIFIED: "AUTH_EMAIL_NOT_VERIFIED",
  AUTH_PASSWORD_HASH_ERROR: "AUTH_PASSWORD_HASH_ERROR",
  AUTH_PASSWORD_VERIFY_ERROR: "AUTH_PASSWORD_VERIFY_ERROR",
  AUTH_SESSION_CREATE_ERROR: "AUTH_SESSION_CREATE_ERROR",
  AUTH_SESSION_LOOKUP_ERROR: "AUTH_SESSION_LOOKUP_ERROR",
  AUTH_SESSION_INVALID: "AUTH_SESSION_INVALID",
  // --- Authentication: flows ---
  AUTH_SIGNUP_FAILED: "AUTH_SIGNUP_FAILED",
  AUTH_LOGIN_FAILED: "AUTH_LOGIN_FAILED",
  AUTH_VERIFICATION_ERROR: "AUTH_VERIFICATION_ERROR",
  AUTH_PASSWORD_RESET_ERROR: "AUTH_PASSWORD_RESET_ERROR",
  AUTH_VALIDATION_ERROR: "AUTH_VALIDATION_ERROR",
  AUTH_RATE_LIMITED: "AUTH_RATE_LIMITED",
  // --- Authentication: legacy / aggregate codes (kept for compatibility) ---
  AUTH_DATABASE_ERROR: "AUTH_DATABASE_ERROR",
  AUTH_SESSION_ERROR: "AUTH_SESSION_ERROR",
  AUTH_OAUTH_ERROR: "AUTH_OAUTH_ERROR",
  // --- Email ---
  EMAIL_DELIVERY_ERROR: "EMAIL_DELIVERY_ERROR",
  // --- Google OAuth ---
  GOOGLE_OAUTH_CONFIGURATION_ERROR: "GOOGLE_OAUTH_CONFIGURATION_ERROR",
  GOOGLE_OAUTH_ERROR: "GOOGLE_OAUTH_ERROR",
  // --- Generic ---
  INTERNAL_ERROR: "INTERNAL_ERROR",
  AUTH_INTERNAL_ERROR: "AUTH_INTERNAL_ERROR"
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export type ErrorCategory =
  | "database"
  | "orm"
  | "authentication"
  | "configuration"
  | "email"
  | "oauth"
  | "validation"
  | "rate_limit"
  | "internal"
  // Legacy category names retained for callers that passed them explicitly.
  | "connection"
  | "timeout"
  | "pool"
  | "query"
  | "schema"
  | "permission";

export type ErrorSeverity = "info" | "warning" | "error" | "critical";

export type AppErrorOptions = {
  operation?: string;
  category?: ErrorCategory;
  statusCode?: number;
  retryable?: boolean;
  severity?: ErrorSeverity;
  /** Safe, user-facing next step. Defaults to the catalogue entry for the code. */
  action?: string;
  cause?: unknown;
  /** Preserve an existing reference ID instead of generating a new one. */
  referenceId?: string;
  details?: Record<string, unknown>;
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly referenceId: string;
  readonly category: ErrorCategory;
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly severity: ErrorSeverity;
  readonly action: string;
  readonly operation: string;
  readonly timestamp: string;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, publicMessage: string, options: AppErrorOptions = {}) {
    super(publicMessage, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.referenceId = options.referenceId ?? randomUUID();
    this.category = options.category ?? categoryForCode(code);
    this.statusCode = options.statusCode ?? statusCodeForCode(code);
    this.retryable = options.retryable ?? retryableForCode(code);
    this.severity = options.severity ?? severityForCode(code);
    this.action = options.action ?? actionForCode(code);
    this.operation = options.operation ?? "unknown";
    this.timestamp = new Date().toISOString();
    this.details = options.details;
  }

  get publicMessage(): string {
    return this.message;
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function createReferenceId(): string {
  return randomUUID();
}

export function getReferenceId(error: unknown): string | undefined {
  return isAppError(error) ? error.referenceId : undefined;
}

/** Signature of any internal failure, expressed for the user and for operators. */
export type ErrorMetadata = {
  category: ErrorCategory;
  statusCode: number;
  retryable: boolean;
  severity: ErrorSeverity;
  action: string;
};

const TRY_AGAIN_LATER_ACTION =
  "Please try again in a few moments. If the problem continues, contact support and share the reference ID.";
const ADMIN_ACTION =
  "Contact the application administrator and share the reference ID so the deployment can be corrected.";

export const ERROR_METADATA: Record<ErrorCode, ErrorMetadata> = {
  DATABASE_CONFIGURATION_ERROR: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must review the database connection settings for this deployment."
  },
  DATABASE_ENV_VAR_MISSING: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must configure the required PostgreSQL environment variable (DATABASE_URL or DATABASE_URL_UNPOOLED)."
  },
  DATABASE_INVALID_URL: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must provide a valid postgres:// or postgresql:// connection string."
  },
  DATABASE_CONNECTION_ERROR: {
    category: "database",
    statusCode: 503,
    retryable: true,
    severity: "critical",
    action: TRY_AGAIN_LATER_ACTION
  },
  DATABASE_DNS_ERROR: {
    category: "database",
    statusCode: 503,
    retryable: true,
    severity: "critical",
    action: "An administrator must verify the PostgreSQL hostname and DNS resolution for this deployment."
  },
  DATABASE_SSL_ERROR: {
    category: "database",
    statusCode: 503,
    retryable: false,
    severity: "critical",
    action: "An administrator must verify PostgreSQL TLS/SSL settings (sslmode=verify-full or CA configuration)."
  },
  DATABASE_PROTOCOL_ERROR: {
    category: "database",
    statusCode: 503,
    retryable: false,
    severity: "critical",
    action: "An administrator must inspect PostgreSQL protocol compatibility (SQLSTATE 08P01) and connection parameters."
  },
  DATABASE_POOLER_INCOMPATIBLE: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must use a direct PostgreSQL connection (DATABASE_URL_UNPOOLED) for migrations and remove pooler-incompatible startup parameters."
  },
  DATABASE_CONNECTION_TIMEOUT: {
    // Deprecated: superseded by DATABASE_TIMEOUT_ERROR. Retained so older logs
    // and responses remain interpretable.
    category: "database",
    statusCode: 503,
    retryable: true,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  DATABASE_TIMEOUT_ERROR: {
    category: "database",
    statusCode: 503,
    retryable: true,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  DATABASE_POOL_EXHAUSTED: {
    category: "database",
    statusCode: 503,
    retryable: true,
    severity: "error",
    action: "Please try again in a moment. If it persists, an administrator must review database connection pool sizing."
  },
  DATABASE_AUTHENTICATION_ERROR: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must verify the database credentials and connection permissions."
  },
  DATABASE_PERMISSION_ERROR: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must review the database role permissions."
  },
  DATABASE_TABLE_MISSING: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "Contact the application administrator to verify that database migrations have been applied."
  },
  DATABASE_COLUMN_MISSING: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "Contact the application administrator to apply the pending database migrations."
  },
  DATABASE_SCHEMA_ERROR: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "Contact the application administrator to verify the database schema and migration history."
  },
  DATABASE_CONSTRAINT_ERROR: {
    category: "database",
    statusCode: 409,
    retryable: false,
    severity: "warning",
    action: "Reload the page and try again. If the conflict continues, contact support with the reference ID."
  },
  DATABASE_QUERY_ERROR: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  DATABASE_MIGRATION_ERROR: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must review and re-run the database migrations."
  },
  DATABASE_MIGRATION_HISTORY_MISSING: {
    category: "database",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must run database migrations against the direct connection (DATABASE_URL_UNPOOLED) to initialize migration history."
  },
  ORM_QUERY_ERROR: {
    category: "orm",
    statusCode: 500,
    retryable: false,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  ORM_CONFIGURATION_ERROR: {
    category: "orm",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: ADMIN_ACTION
  },
  AUTH_CONFIGURATION_ERROR: {
    category: "configuration",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: ADMIN_ACTION
  },
  AUTH_ENVIRONMENT_MISSING: {
    category: "configuration",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must complete the authentication environment configuration."
  },
  AUTH_SECRET_MISSING: {
    category: "configuration",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must configure the authentication signing key before sign-in can work."
  },
  AUTH_SECRET_INVALID: {
    category: "configuration",
    statusCode: 500,
    retryable: false,
    severity: "critical",
    action: "An administrator must replace the invalid authentication signing key in the production configuration."
  },
  AUTH_INVALID_CREDENTIALS: {
    category: "authentication",
    statusCode: 401,
    retryable: true,
    severity: "info",
    action: "Check your email address and password, then try again. Use “Forgot password?” if you need to reset it."
  },
  AUTH_EMAIL_NOT_VERIFIED: {
    category: "authentication",
    statusCode: 403,
    retryable: true,
    severity: "info",
    action: "Open the verification link in your inbox, or request a new verification email."
  },
  AUTH_PASSWORD_HASH_ERROR: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: "Please try again. If the problem continues, contact support and share the reference ID."
  },
  AUTH_PASSWORD_VERIFY_ERROR: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  AUTH_SESSION_CREATE_ERROR: {
    category: "authentication",
    statusCode: 503,
    retryable: true,
    severity: "error",
    action: "Please try signing in again. If it still fails, contact support with the reference ID."
  },
  AUTH_SESSION_LOOKUP_ERROR: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: "Please sign in again. If the problem continues, contact support with the reference ID."
  },
  AUTH_SESSION_INVALID: {
    category: "authentication",
    statusCode: 401,
    retryable: true,
    severity: "info",
    action: "Sign in again to continue."
  },
  AUTH_SIGNUP_FAILED: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  AUTH_LOGIN_FAILED: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  AUTH_VERIFICATION_ERROR: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: "Request a new verification link, or contact support with the reference ID."
  },
  AUTH_PASSWORD_RESET_ERROR: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: "Request a new password reset link, or contact support with the reference ID."
  },
  AUTH_VALIDATION_ERROR: {
    category: "validation",
    statusCode: 400,
    retryable: true,
    severity: "info",
    action: "Review the highlighted fields and submit the form again."
  },
  AUTH_RATE_LIMITED: {
    category: "rate_limit",
    statusCode: 429,
    retryable: true,
    severity: "warning",
    action: "Wait a few minutes before trying again."
  },
  AUTH_DATABASE_ERROR: {
    category: "database",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  AUTH_SESSION_ERROR: {
    category: "authentication",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: "Please sign in again. If the problem continues, contact support with the reference ID."
  },
  AUTH_OAUTH_ERROR: {
    category: "oauth",
    statusCode: 502,
    retryable: true,
    severity: "error",
    action: "Please try signing in with Google again, or use your email and password."
  },
  EMAIL_DELIVERY_ERROR: {
    category: "email",
    statusCode: 500,
    retryable: true,
    severity: "error",
    action: "Please try again in a few minutes. If the email still does not arrive, contact support."
  },
  GOOGLE_OAUTH_CONFIGURATION_ERROR: {
    category: "oauth",
    statusCode: 503,
    retryable: false,
    severity: "critical",
    action: "An administrator must review the Google OAuth client credentials and redirect URI."
  },
  GOOGLE_OAUTH_ERROR: {
    category: "oauth",
    statusCode: 502,
    retryable: true,
    severity: "error",
    action: "Please try signing in with Google again, or use your email and password."
  },
  INTERNAL_ERROR: {
    category: "internal",
    statusCode: 500,
    retryable: false,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  },
  AUTH_INTERNAL_ERROR: {
    category: "internal",
    statusCode: 500,
    retryable: false,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  }
};

/**
 * Metadata for expected client-error codes raised by `AuthError` and other
 * layers that predate the central catalogue. Keeps 4xx payloads consistent
 * (category + action) without renaming established wire codes.
 */
const LEGACY_CODE_METADATA: Record<string, ErrorMetadata> = {
  VALIDATION_ERROR: {
    category: "validation",
    statusCode: 400,
    retryable: true,
    severity: "info",
    action: "Review the highlighted fields and submit the form again."
  },
  INVALID_EMAIL_OR_PASSWORD: {
    category: "authentication",
    statusCode: 401,
    retryable: true,
    severity: "info",
    action: "Check your email address and password, then try again. Use “Forgot password?” if you need to reset it."
  },
  EMAIL_NOT_VERIFIED: {
    category: "authentication",
    statusCode: 403,
    retryable: true,
    severity: "info",
    action: "Open the verification link in your inbox, or request a new verification email."
  },
  INVALID_OR_EXPIRED_TOKEN: {
    category: "authentication",
    statusCode: 400,
    retryable: true,
    severity: "info",
    action: "Request a new verification or password reset email and use the newest link."
  },
  INVALID_ORIGIN: {
    category: "authentication",
    statusCode: 403,
    retryable: false,
    severity: "warning",
    action: "Open SEOFlow directly in your browser and try again."
  },
  OAUTH_NOT_CONFIGURED: {
    category: "oauth",
    statusCode: 503,
    retryable: false,
    severity: "critical",
    action: "An administrator must configure Google sign-in, or continue with your email and password."
  },
  RATE_LIMITED: {
    category: "rate_limit",
    statusCode: 429,
    retryable: true,
    severity: "warning",
    action: "Wait a few minutes before trying again."
  },
  UNAUTHENTICATED: {
    category: "authentication",
    statusCode: 401,
    retryable: true,
    severity: "info",
    action: "Sign in again to continue."
  },
  FORBIDDEN: {
    category: "authentication",
    statusCode: 403,
    retryable: false,
    severity: "warning",
    action: "Ask a workspace administrator for the required permissions."
  },
  NOT_FOUND: {
    category: "internal",
    statusCode: 404,
    retryable: false,
    severity: "info",
    action: "Check the address and try again."
  }
};

export function metadataForCode(code: string): ErrorMetadata {
  if (code in ERROR_METADATA) return ERROR_METADATA[code as ErrorCode];
  if (code in LEGACY_CODE_METADATA) return LEGACY_CODE_METADATA[code];
  return {
    category: "internal",
    statusCode: 500,
    retryable: false,
    severity: "error",
    action: TRY_AGAIN_LATER_ACTION
  };
}

function categoryForCode(code: ErrorCode): ErrorCategory {
  return ERROR_METADATA[code]?.category ?? "internal";
}

function statusCodeForCode(code: ErrorCode): number {
  return ERROR_METADATA[code]?.statusCode ?? 500;
}

function retryableForCode(code: ErrorCode): boolean {
  return ERROR_METADATA[code]?.retryable ?? false;
}

function severityForCode(code: ErrorCode): ErrorSeverity {
  return ERROR_METADATA[code]?.severity ?? "error";
}

function actionForCode(code: ErrorCode): string {
  return ERROR_METADATA[code]?.action ?? TRY_AGAIN_LATER_ACTION;
}

/** Safe, public-facing messages. Never include internals. */
export const PUBLIC_MESSAGES: Record<ErrorCode, string> = {
  DATABASE_CONFIGURATION_ERROR:
    "SEOFlow cannot reach its database because the connection configuration is incomplete or invalid.",
  DATABASE_ENV_VAR_MISSING:
    "SEOFlow cannot reach its database because a required database environment variable is missing.",
  DATABASE_INVALID_URL:
    "SEOFlow cannot reach its database because the configured database connection string is invalid.",
  DATABASE_CONNECTION_ERROR:
    "SEOFlow cannot connect to its database. The database may be temporarily unavailable or its connection configuration may be incorrect.",
  DATABASE_DNS_ERROR:
    "SEOFlow cannot resolve its database host address. The database endpoint may be misconfigured or temporarily unreachable.",
  DATABASE_SSL_ERROR:
    "SEOFlow could not establish a verified encrypted TLS connection with its database.",
  DATABASE_PROTOCOL_ERROR:
    "The database connection failed due to a PostgreSQL wire protocol violation.",
  DATABASE_POOLER_INCOMPATIBLE:
    "The database operation is incompatible with the configured PostgreSQL connection pooler.",
  DATABASE_CONNECTION_TIMEOUT: "The database took too long to respond. Please try again shortly.",
  DATABASE_TIMEOUT_ERROR: "The database request timed out. Please try again shortly.",
  DATABASE_POOL_EXHAUSTED:
    "The database is handling too many connections right now. Please try again shortly.",
  DATABASE_AUTHENTICATION_ERROR:
    "SEOFlow could not authenticate with its database. An administrator must check the database credentials and connection permissions.",
  DATABASE_PERMISSION_ERROR:
    "The database rejected the request because the application role lacks permission. An administrator must review the database permissions.",
  DATABASE_TABLE_MISSING:
    "A required database table is missing. The database migrations may not have been applied.",
  DATABASE_COLUMN_MISSING:
    "A required database column is missing. The database schema is older than this version of SEOFlow.",
  DATABASE_SCHEMA_ERROR:
    "The database schema does not match the structure SEOFlow expects. The migration history should be checked.",
  DATABASE_CONSTRAINT_ERROR:
    "The database rejected this change because it conflicts with existing data. Reload the page and try again.",
  DATABASE_QUERY_ERROR:
    "A database operation failed. The system recorded diagnostic information for investigation.",
  DATABASE_MIGRATION_ERROR:
    "The database could not be upgraded to the expected schema. An administrator must review the migrations.",
  DATABASE_MIGRATION_HISTORY_MISSING:
    "The database migration history table is missing. Database migrations have not been initialized.",
  ORM_QUERY_ERROR:
    "SEOFlow encountered an error while executing a database query. Diagnostic information was recorded for investigation.",
  ORM_CONFIGURATION_ERROR:
    "The database ORM configuration is invalid. An administrator must review the database initialization and environment configuration.",
  AUTH_CONFIGURATION_ERROR:
    "The authentication service is not configured correctly. An administrator must review the deployment configuration.",
  AUTH_ENVIRONMENT_MISSING:
    "A required authentication environment variable is missing. An administrator must complete the deployment configuration.",
  AUTH_SECRET_MISSING:
    "The authentication signing key is missing. An administrator must configure the required authentication environment variable.",
  AUTH_SECRET_INVALID:
    "The authentication signing key configuration is invalid. An administrator must review the production configuration.",
  AUTH_INVALID_CREDENTIALS: "Invalid email or password. Please check your credentials and try again.",
  AUTH_EMAIL_NOT_VERIFIED:
    "Your email address has not been verified. Check your inbox for the verification link.",
  AUTH_PASSWORD_HASH_ERROR:
    "SEOFlow could not securely process your password. Please try again. If the problem continues, contact support.",
  AUTH_PASSWORD_VERIFY_ERROR:
    "SEOFlow could not verify your credentials because an internal authentication operation failed.",
  AUTH_SESSION_CREATE_ERROR:
    "Your credentials were accepted, but SEOFlow could not create your login session. Please try again.",
  AUTH_SESSION_LOOKUP_ERROR:
    "SEOFlow could not retrieve your login session. Please sign in again.",
  AUTH_SESSION_INVALID: "Your login session is invalid or has expired. Please sign in again.",
  AUTH_SIGNUP_FAILED: "We couldn't create your account. Please try again shortly.",
  AUTH_LOGIN_FAILED: "We couldn't sign you in. Please try again shortly.",
  AUTH_VERIFICATION_ERROR:
    "SEOFlow could not verify your email address. Please request a new verification link.",
  AUTH_PASSWORD_RESET_ERROR:
    "SEOFlow could not process your password reset. Please request a new reset link and try again.",
  AUTH_VALIDATION_ERROR: "Some of the information provided is invalid. Review the highlighted fields.",
  AUTH_RATE_LIMITED: "Too many authentication attempts. Please wait before trying again.",
  AUTH_DATABASE_ERROR:
    "The authentication service could not complete a database operation. Please try again shortly.",
  AUTH_SESSION_ERROR: "We couldn't verify your session. Please sign in again.",
  AUTH_OAUTH_ERROR: "Google authentication could not be completed. Please try again.",
  EMAIL_DELIVERY_ERROR: "SEOFlow could not send the requested email. Please try again later.",
  GOOGLE_OAUTH_CONFIGURATION_ERROR:
    "Google sign-in is not configured correctly. An administrator must review the OAuth credentials.",
  GOOGLE_OAUTH_ERROR: "Google authentication could not be completed. Please try again.",
  INTERNAL_ERROR:
    "An unexpected error occurred. The system recorded diagnostic information for investigation.",
  AUTH_INTERNAL_ERROR:
    "An unexpected authentication error occurred. The system recorded diagnostic information for investigation."
};

// ---------------------------------------------------------------------------
// Evidence extraction (PostgreSQL / Node driver / Drizzle, including causes)
// ---------------------------------------------------------------------------

/** PostgreSQL connection-class SQLSTATEs plus Node network error codes. */
const PG_CONNECTION_CODES = new Set([
  "08000", "08001", "08003", "08004", "08006", "08007",
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN",
  "57P01", "57P02", "57P03"
]);
/** Database does not exist. */
const PG_CONFIGURATION_CODES = new Set(["3D000"]);
/** Query cancellation / statement timeout / connect timeout / lock timeout. */
const PG_TIMEOUT_CODES = new Set(["ETIMEDOUT", "CONNECT_TIMEOUT", "57014", "57P05", "55P03"]);
const PG_POOL_CODES = new Set(["53300", "53400"]);
/** 28P01 invalid password, 28000 invalid authorization specification. */
const PG_AUTHENTICATION_CODES = new Set(["28P01", "28000"]);
/** 42501 insufficient privilege. */
const PG_PERMISSION_CODES = new Set(["42501"]);
/** 42P01 undefined table, 42703 undefined column — handled separately. */
const PG_TABLE_MISSING_CODES = new Set(["42P01"]);
const PG_COLUMN_MISSING_CODES = new Set(["42703"]);
const PG_SCHEMA_CODES = new Set([
  "3F000", "42P02", "42704", "42883", "42809", "42P07", "42P10"
]);
const PG_CONSTRAINT_CODES = new Set(["23502", "23503", "23505", "23514", "23P01"]);

/**
 * True when `code` is a PostgreSQL SQLSTATE rather than a Node/system errno
 * code. SQLSTATEs are five characters whose class is a two-digit group or one
 * of the PostgreSQL-specific prefixes (XX internal error, P0 PL/pgSQL).
 */
export function isSqlState(code: string): boolean {
  return isSqlStateCode(code);
}

/**
 * Collect the chain of errors reachable through `cause` / `originalError` /
 * `driverError`. Drizzle and `pg` wrap driver failures, so evidence may live on
 * a nested object rather than the thrown value itself.
 */
export function errorCauseChain(error: unknown): unknown[] {
  return collectErrorCauseChain(error);
}

/** First SQLSTATE / driver code found on the error or its cause chain. */
export function findPgErrorCode(error: unknown): string | undefined {
  return extractErrorCodes(error).primaryCode;
}

function combinedMessage(error: unknown): string {
  const messages = errorCauseChain(error)
    .map((item) => (item instanceof Error ? item.message : typeof item === "string" ? item : ""))
    .filter((message) => message.length > 0);
  return messages.join(" | ");
}

/** Drizzle's own error classes (e.g. DrizzleQueryError) and other ORM wrappers. */
export function isDrizzleError(error: unknown): boolean {
  return isDrizzleErrorChain(error);
}

function looksLikeTimeout(error: unknown): boolean {
  return /(timeout|timed out|etimedout)/i.test(combinedMessage(error));
}

function looksLikeMissingTable(error: unknown): boolean {
  return /(relation "[^"]+" does not exist|table "[^"]+" does not exist|relation .* does not exist|table .* does not exist)/i.test(
    combinedMessage(error)
  );
}

function looksLikeMissingColumn(error: unknown): boolean {
  return /(column "[^"]+" does not exist|column .* does not exist)/i.test(combinedMessage(error));
}

function looksLikeDatabaseAuthenticationFailure(error: unknown): boolean {
  return /(password authentication failed|no pg_hba\.conf entry|role "[^"]+" does not exist|authentication failed for user|sasl authentication failed)/i.test(
    combinedMessage(error)
  );
}

function looksLikePoolExhaustion(error: unknown): boolean {
  return /(too many clients already|too many connections|remaining connection slots|no more connections allowed)/i.test(
    combinedMessage(error)
  );
}

function looksLikeSslOrTlsError(error: unknown): boolean {
  return /(server does not support ssl|ssl connection is required|self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate has expired|hostname\/ip does not match certificate|tls handshake|ssl\/tls)/i.test(
    combinedMessage(error)
  );
}

function looksLikePoolerIncompatibility(error: unknown): boolean {
  return /(unsupported startup parameter|pgbouncer|please use unpooled connection|in transaction pooling mode|prepared statement "[^"]+" (already exists|does not exist))/i.test(
    combinedMessage(error)
  );
}

function looksLikeSchemaMismatch(error: unknown): boolean {
  for (const item of errorCauseChain(error)) {
    const name = (item as { name?: unknown } | null | undefined)?.name;
    if (typeof name === "string" && /schemamismatch/i.test(name)) return true;
  }
  return /(schema.*mismatch|unexpected-required-column|missing-table|missing-column)/i.test(
    combinedMessage(error)
  );
}

export function isDatabaseError(error: unknown): boolean {
  if (isAppError(error)) return error.code.startsWith("DATABASE_") || error.code.startsWith("ORM_");
  const { sqlState, driverCode } = extractErrorCodes(error);
  const code = sqlState ?? driverCode;
  if (code) {
    return (
      PG_CONNECTION_CODES.has(code) ||
      PG_DNS_CODES.has(code) ||
      PG_SSL_CODES.has(code) ||
      /^ERR_(TLS|SSL)_/.test(code) ||
      PG_PROTOCOL_CODES.has(code) ||
      PG_POOLER_INCOMPATIBLE_SQLSTATES.has(code) ||
      PG_TIMEOUT_CODES.has(code) ||
      PG_POOL_CODES.has(code) ||
      PG_AUTHENTICATION_CODES.has(code) ||
      PG_PERMISSION_CODES.has(code) ||
      PG_TABLE_MISSING_CODES.has(code) ||
      PG_COLUMN_MISSING_CODES.has(code) ||
      PG_SCHEMA_CODES.has(code) ||
      PG_CONFIGURATION_CODES.has(code) ||
      PG_CONSTRAINT_CODES.has(code) ||
      isSqlState(code)
    );
  }
  return (
    looksLikeTimeout(error) ||
    looksLikeMissingTable(error) ||
    looksLikeMissingColumn(error) ||
    looksLikeDatabaseAuthenticationFailure(error) ||
    looksLikePoolExhaustion(error) ||
    looksLikeSslOrTlsError(error) ||
    looksLikePoolerIncompatibility(error) ||
    looksLikeSchemaMismatch(error) ||
    isDrizzleError(error)
  );
}

type Classification = { code: ErrorCode; retryable?: boolean; details?: Record<string, unknown> };

/**
 * Map database evidence (SQLSTATE, driver code, ORM error) to a specific error
 * code using the centralized database classifier. Returns null when there is no
 * reliable database evidence (e.g., an unrelated SMTP or application error).
 */
function classifyDatabaseEvidence(error: unknown, operation = "database"): Classification | null {
  if (!isDatabaseError(error)) return null;
  const classified = classifyDatabaseFailure(error, { operation, context: "runtime" });
  const mappedCode = (classified.code in ERROR_CODES ? classified.code : ERROR_CODES.DATABASE_QUERY_ERROR) as ErrorCode;
  const pgCode = classified.sqlState ?? classified.driverCode;
  return {
    code: mappedCode,
    retryable: classified.retryable,
    details: {
      ...(pgCode ? { pgCode } : {}),
      ...(classified.sqlState ? { sqlState: classified.sqlState } : {}),
      ...(classified.driverCode ? { driverCode: classified.driverCode } : {}),
      ...classified.diagnostics
    }
  };
}

/**
 * Walk the wrapped error chain of an already classified AppError and refine
 * generic schema codes into specific ones (table vs column) while preserving
 * the original reference ID. Never changes an unrelated, already specific code.
 */
function refineClassifiedError(error: AppError, operation: string): AppError {
  if (
    error.code !== ERROR_CODES.DATABASE_SCHEMA_ERROR &&
    error.code !== ERROR_CODES.DATABASE_QUERY_ERROR &&
    error.code !== ERROR_CODES.AUTH_DATABASE_ERROR
  ) {
    return error;
  }
  const evidence = classifyDatabaseEvidence(error.cause ?? error, operation);
  if (!evidence || evidence.code === error.code) return error;
  return new AppError(evidence.code, PUBLIC_MESSAGES[evidence.code], {
    operation,
    cause: error,
    referenceId: error.referenceId,
    retryable: evidence.retryable ?? retryableForCode(evidence.code),
    details: { ...error.details, ...evidence.details }
  });
}

/** Classify any thrown value into a stable database-related AppError. */
export function classifyDatabaseError(error: unknown, operation = "database"): AppError {
  if (isAppError(error)) return error;

  const evidence = classifyDatabaseEvidence(error, operation);
  if (evidence) {
    return new AppError(evidence.code, PUBLIC_MESSAGES[evidence.code], {
      operation,
      cause: error,
      retryable: evidence.retryable ?? retryableForCode(evidence.code),
      details: evidence.details
    });
  }
  // Fall back to query error: the pool was usable but the operation failed.
  return new AppError(ERROR_CODES.DATABASE_QUERY_ERROR, PUBLIC_MESSAGES.DATABASE_QUERY_ERROR, {
    operation,
    cause: error
  });
}

/**
 * Classify any thrown value into an AppError for an authentication operation.
 *
 * - Known AppErrors keep their code and reference ID (only refined by evidence).
 * - PostgreSQL and Drizzle failures map onto their specific database or ORM
 *   code, never onto a single generic "database" code.
 * - Everything else maps onto `fallback` (or AUTH_INTERNAL_ERROR).
 *
 * Expected client errors (`AuthError`) never reach this function — the route
 * wrapper returns them directly.
 */
export function classifyAuthError(
  error: unknown,
  operation: string,
  fallback: ErrorCode = ERROR_CODES.AUTH_INTERNAL_ERROR
): AppError {
  if (isAppError(error)) {
    const refined = refineClassifiedError(error, operation);
    // Keep the reported operation in sync without inventing a new reference ID.
    if (refined === error && error.operation === "unknown") {
      return new AppError(error.code, error.message, {
        operation,
        cause: error.cause,
        referenceId: error.referenceId,
        details: error.details,
        category: error.category,
        statusCode: error.statusCode,
        retryable: error.retryable,
        severity: error.severity,
        action: error.action
      });
    }
    return refined;
  }

  const evidence = classifyDatabaseEvidence(error, operation);
  if (evidence) {
    return new AppError(evidence.code, PUBLIC_MESSAGES[evidence.code], {
      operation,
      cause: error,
      retryable: evidence.retryable ?? retryableForCode(evidence.code),
      details: evidence.details
    });
  }

  return new AppError(fallback, PUBLIC_MESSAGES[fallback], { operation, cause: error });
}

/** Generic classifier used by HTTP handlers and the auth route wrapper. */
export function classifyError(error: unknown, operation: string): AppError {
  if (isAppError(error)) return error;
  if (isDatabaseError(error)) return classifyDatabaseError(error, operation);
  return new AppError(ERROR_CODES.INTERNAL_ERROR, PUBLIC_MESSAGES.INTERNAL_ERROR, {
    operation,
    cause: error
  });
}

// ---------------------------------------------------------------------------
// Public payloads
// ---------------------------------------------------------------------------

export type PublicErrorPayload = {
  code: ErrorCode;
  referenceId: string;
  category: ErrorCategory;
  severity: ErrorSeverity;
  message: string;
  action: string;
  timestamp: string;
  retryable: boolean;
  operation: string;
};

/** Build the safe, flat client-facing payload. Never leaks internals. */
export function toPublicError(error: unknown, operation?: string): PublicErrorPayload {
  const appError = classifyError(error, operation ?? "error");
  return {
    code: appError.code,
    referenceId: appError.referenceId,
    category: appError.category,
    severity: appError.severity,
    message: appError.message,
    action: appError.action,
    timestamp: appError.timestamp,
    retryable: appError.retryable,
    operation: appError.operation
  };
}

/** Canonical structured API error body: `{ success: false, error: { … } }`. */
export type ErrorResponseBody = {
  success: false;
  error: {
    code: string;
    message: string;
    category: ErrorCategory;
    referenceId: string;
    retryable: boolean;
    action: string;
    severity: ErrorSeverity;
    status: number;
    operation?: string;
    timestamp?: string;
    issues?: unknown[];
    [key: string]: unknown;
  };
};

export type ErrorResponseInput = {
  code: string;
  message?: string;
  status?: number;
  category?: ErrorCategory;
  retryable?: boolean;
  severity?: ErrorSeverity;
  action?: string;
  /** Pass `null` to omit the reference ID (expected client errors with no log entry). */
  referenceId?: string | null;
  operation?: string;
  timestamp?: string;
  issues?: unknown[];
  details?: Record<string, unknown>;
};

/**
 * Assemble the wire payload shared by every authentication route. Metadata is
 * derived from the code catalogue when a caller does not override it, so an
 * expected 4xx and an unexpected 5xx always share one shape.
 */
/** Safe default messages for legacy (non-catalogue) codes. */
const LEGACY_MESSAGES: Record<string, string> = {
  VALIDATION_ERROR: "Some of the information provided is invalid. Review the highlighted fields.",
  INVALID_EMAIL_OR_PASSWORD: "Invalid email or password. Please check your credentials and try again.",
  EMAIL_NOT_VERIFIED: "Your email address has not been verified. Check your inbox for the verification link.",
  INVALID_OR_EXPIRED_TOKEN: "This link is invalid or has expired. Please request a new one.",
  INVALID_ORIGIN: "Cross-site requests are not allowed.",
  OAUTH_NOT_CONFIGURED: "Google sign-in is not configured for this deployment.",
  RATE_LIMITED: "Too many requests. Please wait before trying again.",
  UNAUTHENTICATED: "Sign in to continue.",
  FORBIDDEN: "You do not have permission to perform this action.",
  NOT_FOUND: "Not found."
};

export function buildErrorResponseBody(input: ErrorResponseInput): ErrorResponseBody {
  const metadata = metadataForCode(input.code);
  const status = input.status ?? metadata.statusCode;
  const severity =
    input.severity ?? (input.code in ERROR_METADATA ? metadata.severity : severityFromStatus(status));
  const referenceId = input.referenceId === null ? null : (input.referenceId ?? createReferenceId());
  const error: ErrorResponseBody["error"] = {
    code: input.code,
    message:
      input.message ??
      (input.code in PUBLIC_MESSAGES
        ? PUBLIC_MESSAGES[input.code as ErrorCode]
        : (LEGACY_MESSAGES[input.code] ?? "The request could not be completed.")),
    category: input.category ?? metadata.category,
    referenceId: referenceId ?? "",
    retryable: input.retryable ?? metadata.retryable,
    action: input.action ?? metadata.action,
    severity,
    status
  };
  if (!referenceId) delete (error as { referenceId?: string }).referenceId;
  if (input.operation) error.operation = input.operation;
  if (input.timestamp) error.timestamp = input.timestamp;
  if (input.issues) error.issues = input.issues;
  if (input.details) error.details = input.details;
  return { success: false, error };
}

function severityFromStatus(status: number): ErrorSeverity {
  if (status >= 500) return "error";
  if (status >= 400) return "warning";
  return "info";
}
