/**
 * Expected, client-facing authentication errors (4xx / 503 configuration).
 *
 * These represent normal protocol outcomes (wrong password, unverified email,
 * invalid/expired token, validation failure) and are returned directly to the
 * client without generating an incident reference ID.
 */
export class AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export function isAuthError(error: unknown): error is AuthError {
  return error instanceof AuthError;
}
