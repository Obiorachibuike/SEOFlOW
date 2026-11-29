import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import {
  ERROR_CODES,
  classifyAuthError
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

/**
 * Standard HTTP wrapper for authentication route handlers.
 *
 * - Validates Origin on state-changing requests (CSRF protection).
 * - Returns expected 4xx AuthErrors cleanly without reference IDs.
 * - Classifies unexpected / database / email errors into stable codes with
 *   a single traceable reference ID and sanitized JSON log line.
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
    if (isAuthError(error)) {
      return Response.json(
        { code: error.code, message: error.message },
        { status: error.status, headers: { "Cache-Control": "no-store" } }
      );
    }

    if (error instanceof ZodError) {
      return Response.json(
        { code: "VALIDATION_ERROR", message: error.issues[0]?.message ?? "The request did not pass validation." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    if (error instanceof HttpError) {
      return Response.json(
        { code: error.code, message: error.message },
        { status: error.status, headers: { "Cache-Control": "no-store" } }
      );
    }

    const appError = classifyAuthError(error, operation, ERROR_CODES.INTERNAL_ERROR);
    logger.error("AUTH_REQUEST_FAILED", {
      operation,
      code: appError.code,
      referenceId: appError.referenceId,
      requestId,
      method,
      path,
      statusCode: appError.statusCode,
      retryable: appError.retryable,
      latencyMs: Date.now() - started,
      ...errorDiagnostics(error)
    });

    return Response.json(
      {
        code: appError.code,
        referenceId: appError.referenceId,
        message: appError.message,
        retryable: appError.retryable
      },
      { status: appError.statusCode, headers: { "Cache-Control": "no-store" } }
    );
  }
}
