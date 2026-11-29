import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError, ERROR_CODES, PUBLIC_MESSAGES } from "@/lib/errors";
import { logger } from "@/lib/logger";

export const SESSION_COOKIE_NAME = "seoflow_session";
export const GOOGLE_OAUTH_STATE_COOKIE_NAME = "seoflow_google_oauth_state";

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1_000;
export const SESSION_REFRESH_THRESHOLD_MS = SESSION_TTL_MS / 2;
export const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1_000; // 24 hours
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1_000; // 1 hour

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production";
}

function isProductionBuild(): boolean {
  return process.env.NEXT_PHASE === "phase-production-build";
}

/** Minimum acceptable length for the authentication signing key. */
export const AUTH_SECRET_MIN_LENGTH = 32;

/**
 * Resolve the server-side authentication secret (`AUTH_SECRET`, or the legacy
 * fallback `SESSION_SECRET`).
 *
 * - A build-time placeholder is used only while `next build` collects page
 *   data.
 * - Production runtime fails closed: a missing key raises
 *   AUTH_SECRET_MISSING, a too-short key raises AUTH_SECRET_INVALID.
 * - The thrown errors never contain the secret value.
 */
export function resolveAuthSecret(): string {
  const secret = process.env.AUTH_SECRET?.trim() || process.env.SESSION_SECRET?.trim();
  if (secret) {
    if (isProductionRuntime() && secret.length < AUTH_SECRET_MIN_LENGTH) {
      logger.warn("AUTH_CONFIGURATION_WARNING", {
        operation: "auth.config",
        reason: `AUTH_SECRET is shorter than ${AUTH_SECRET_MIN_LENGTH} characters`
      });
      if (process.env.AUTH_SECRET_ALLOW_SHORT === "true") return secret;
      throw new AppError(ERROR_CODES.AUTH_SECRET_INVALID, PUBLIC_MESSAGES.AUTH_SECRET_INVALID, {
        operation: "auth.config",
        details: { variable: "AUTH_SECRET", reason: `must contain at least ${AUTH_SECRET_MIN_LENGTH} characters` }
      });
    }
    return secret;
  }
  if (isProductionBuild()) return "build-only-secret-never-use-this-at-runtime-32-characters";
  if (isProductionRuntime()) {
    throw new AppError(ERROR_CODES.AUTH_SECRET_MISSING, PUBLIC_MESSAGES.AUTH_SECRET_MISSING, {
      operation: "auth.config",
      details: { reason: "Neither AUTH_SECRET nor SESSION_SECRET is set in production" }
    });
  }
  return "local-development-secret-change-this-before-deploying-32-characters";
}

/** Resolve and normalize the public application origin. */
export function resolveAppUrl(): string {
  const candidate =
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    "http://localhost:3000";
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    return url.origin;
  } catch {
    // A value exists but is malformed: this is a configuration error, not a
    // missing variable.
    throw new AppError(ERROR_CODES.AUTH_CONFIGURATION_ERROR, PUBLIC_MESSAGES.AUTH_CONFIGURATION_ERROR, {
      operation: "auth.config",
      details: { variable: "NEXT_PUBLIC_APP_URL", reason: "must be an absolute http(s) URL" }
    });
  }
}

export function resolveTrustedOrigins(appUrl: string): string[] {
  const origins = new Set<string>([appUrl]);
  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    try {
      origins.add(new URL(`https://${vercelUrl}`).origin);
    } catch {
      logger.warn("AUTH_CONFIGURATION_WARNING", {
        operation: "auth.config",
        reason: "VERCEL_URL is not a valid hostname"
      });
    }
  }
  return [...origins];
}

export function isEmailVerificationRequired(): boolean {
  return (process.env.REQUIRE_EMAIL_VERIFICATION ?? "").trim().toLowerCase() !== "false";
}

/** Restrict redirect targets to safe same-origin relative paths. */
export function sanitizeCallbackUrl(value: unknown, fallback = "/dashboard"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    /[\r\n\0]/.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const raw = trimmed.slice(prefix.length).trim();
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

export function buildSessionCookie(rawToken: string, maxAgeSeconds = SESSION_TTL_SECONDS): string {
  const attributes = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`
  ];
  if (isProductionRuntime()) attributes.push("Secure");
  return attributes.join("; ");
}

export function buildClearSessionCookie(): string {
  const attributes = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0"
  ];
  if (isProductionRuntime()) attributes.push("Secure");
  return attributes.join("; ");
}

export function signPayload(payload: object, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

export function verifySignedPayload<T>(token: string, secret: string): T | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const encoded = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(encoded).digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function safeEqualStrings(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
