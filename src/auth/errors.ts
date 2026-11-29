/**
 * Expected, client-facing authentication errors (4xx, plus 503 for an
 * unconfigured integration).
 *
 * These represent normal protocol outcomes (wrong password, unverified email,
 * invalid/expired token, validation failure) and are returned directly to the
 * client. They do not represent incidents, so they carry no reference ID —
 * unless the server cannot serve the request because of configuration.
 */
import type { ErrorCategory } from "@/lib/errors";

export class AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { category?: ErrorCategory; action?: string } = {}
  ) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
    this.category = options.category;
    this.action = options.action;
  }

  /** Optional override; the route wrapper falls back to the code catalogue. */
  readonly category?: ErrorCategory;
  /** Optional user guidance override; the route wrapper falls back to the catalogue. */
  readonly action?: string;
}

export function isAuthError(error: unknown): error is AuthError {
  return error instanceof AuthError;
}
