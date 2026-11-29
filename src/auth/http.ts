import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import {
  ERROR_CODES,
  buildErrorResponseBody,
  classifyAuthError,
  metadataForCode,
  type ErrorCategory
} from "@/lib/errors";
import { HttpError, readJson } from "@/lib/http";
import { logger, errorDiagnostics } from "@/lib/logger";
import { AuthError, isAuthError } from "./errors";
import { resolveAppUrl, resolveTrustedOrigins } from "./config";

export function extractRequestMeta(request: Request): { ipAddress: string | null; userAgent: string | null } {
  const forwarded = request.headers.get("x-forwarded-for");
  const ip = (forwarded ? forwarded.split(",")[0]?.trim() : request.headers.get("x-real-ip")?.trim()) || null;
  const userAgent = request.headers.get("user-agent")?.trim() || null;
  return {
    ipAddress: ip ? ip.slice(0, 64) : null,
    userAgent: userAgent ? userAgent.slice(0, 512) : null
  };
}

export async function readJsonObject(request: Request, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const parsed = await readJson(request, maxBytes);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuthError(400, "VALIDATION_ERROR", "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function assertTrustedOrigin(request: Request): void {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
    return;
  }
  const originHeader = request.headers.get("origin");
  if (!originHeader) return;

  let normalizedOrigin: string;
  try {
    normalizedOrigin = new URL(originHeader).origin;
  } catch {
    throw new AuthError(403, "INVALID_ORIGIN", "Cross-site requests are not allowed.");
  }

  const allowed = new Set<string>(resolveTrustedOrigins(resolveAppUrl()));
  try {
    const requestUrl = new URL(request.url);
    allowed.add(requestUrl.origin);

    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    const host = forwardedHost || request.headers.get("host")?.trim();
    const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const proto = forwardedProto === "https" || forwardedProto === "http" ? `${forwardedProto}:` : requestUrl.protocol;
    if (host) {
      try {
        allowed.add(new URL(`${proto}//${host}`).origin);
      } catch {
        // Ignore malformed Host header.
      }
    }
  } catch {
    // Ignore unparseable request URL.
  }

  if (!allowed.has(normalizedOrigin)) {
    throw new AuthError(403, "INVALID_ORIGIN", "Cross-site requests are not allowed.");
  }
}

function jsonResponse(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...extraHeaders }
  });
}

/**
 * Structured error body shared by every authentication route.
 *
 * Canonical shape (machine-readable, consumable by the frontend):
 *   { success: false, error: { code, message, category, referenceId, retryable, action, severity, status } }
 *
 * The legacy flat fields (`code`, `message`, `referenceId`, `retryable`) are
 * mirrored at the top level so older clients keep working unchanged.
 */
function errorBody(input: {
  code: string;
  message?: string;
  status: number;
  category?: ErrorCategory;
  retryable?: boolean;
  severity?: "info" | "warning" | "error" | "critical";
  action?: string;
  referenceId?: string | null;
  operation?: string;
  issues?: unknown[];
}): Record<string, unknown> {
  const payload = buildErrorResponseBody(input);
  const { code, message, referenceId, retryable } = payload.error;
  return {
    ...payload,
    code,
    message,
    ...(referenceId ? { referenceId } : {}),
    retryable
  };
}

/**
 * Standard HTTP wrapper for authentication route handlers.
 *
 * Guarantees:
 * 1. Validates Origin on state-changing requests (CSRF protection).
 * 2. Preserves known application errors and their original codes — a known
 *    meaningful error is never replaced by a generic one.
 * 3. Classifies PostgreSQL/Drizzle evidence (SQLSTATE read from the cause
 *    chain) into specific codes such as DATABASE_TABLE_MISSING.
 * 4. Generates exactly one reference ID per unexpected failure and logs it,
 *    so the ID shown to the user matches the server log entry.
 * 5. Returns the structured `{ success: false, error: { … } }` body and never
 *    exposes SQL, connection strings, stack traces or secret values.
 */
export async function handleAuthRoute(
  request: Request,
  operation: string,
  handler: () => Promise<Response>
): Promise<Response> {
  const started = Date.now();
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  const method = request.method;
  const path = (() => {
    try {
      return new URL(request.url).pathname;
    } catch {
      return "/api/auth";
    }
  })();

  try {
    assertTrustedOrigin(request);
    return await handler();
  } catch (error) {
    // --- Expected client outcomes: no incident reference ID is generated. ---
    if (isAuthError(error)) {
      return jsonResponse(
        errorBody({
          code: error.code,
          message: error.message,
          status: error.status,
          category: error.category,
          action: error.action,
          referenceId: null,
          operation
        }),
        error.status
      );
    }

    if (error instanceof ZodError) {
      return jsonResponse(
        errorBody({
          code: ERROR_CODES.AUTH_VALIDATION_ERROR,
          message: error.issues[0]?.message ?? "The request did not pass validation.",
          status: 400,
          referenceId: null,
          operation,
          issues: error.issues
        }),
        400
      );
    }

    if (error instanceof HttpError) {
      const metadata = metadataForCode(error.code);
      return jsonResponse(
        errorBody({
          code: error.code,
          message: error.message,
          status: error.status,
          category: metadata.category,
          retryable: metadata.retryable,
          action: metadata.action,
          referenceId: null,
          operation
        }),
        error.status
      );
    }

    // --- Unexpected failure: classify, log, and report once. ---
    const appError = classifyAuthError(error, operation, ERROR_CODES.AUTH_INTERNAL_ERROR);

    logger.error("AUTH_REQUEST_FAILED", {
      operation,
      code: appError.code,
      category: appError.category,
      severity: appError.severity,
      referenceId: appError.referenceId,
      requestId,
      method,
      path,
      statusCode: appError.statusCode,
      retryable: appError.retryable,
      latencyMs: Date.now() - started,
      ...errorDiagnostics(error),
      ...(appError.details ? { details: appError.details } : {})
    });

    return jsonResponse(
      errorBody({
        code: appError.code,
        message: appError.message,
        status: appError.statusCode,
        category: appError.category,
        retryable: appError.retryable,
        severity: appError.severity,
        action: appError.action,
        referenceId: appError.referenceId,
        operation
      }),
      appError.statusCode,
      { "x-reference-id": appError.referenceId, "x-request-id": requestId }
    );
  }
}
