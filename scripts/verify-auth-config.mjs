#!/usr/bin/env node
/**
 * Production authentication configuration verification.
 *
 * Reports only presence, length class and URL shape — NEVER a value. Safe to
 * run in CI, on a server, or locally against a production .env file.
 *
 * Usage:
 *   node scripts/verify-auth-config.mjs
 *   npm run auth:verify-config
 *
 * Exit codes: 0 = ready, 1 = blocking problems, 0 with warnings otherwise.
 */

import { existsSync } from "node:fs";

function loadEnv() {
  try {
    process.loadEnvFile?.();
  } catch {
    // No .env file — rely on the process environment.
  }
}

const present = (name) => Boolean(process.env[name]?.trim());
const lengthClass = (value) => {
  const length = (value ?? "").trim().length;
  if (length === 0) return "missing";
  if (length < 32) return "too-short";
  if (length < 64) return "ok";
  return "strong";
};

function checkAppUrl() {
  const raw = process.env.NEXT_PUBLIC_APP_URL?.trim() || process.env.APP_URL?.trim();
  if (!raw) return { ok: false, code: "AUTH_ENVIRONMENT_MISSING", detail: "not set" };
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { ok: false, code: "AUTH_CONFIGURATION_ERROR", detail: "unsupported protocol" };
    }
    const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol === "http:" && !isLocal) {
      return { ok: false, code: "AUTH_CONFIGURATION_ERROR", detail: "must use https outside localhost" };
    }
    return { ok: true, origin: url.origin, secretPath: `${url.pathname}` };
  } catch {
    return { ok: false, code: "AUTH_CONFIGURATION_ERROR", detail: "not an absolute URL" };
  }
}

function checkDatabaseUrl() {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw) return { ok: false, code: "DATABASE_CONFIGURATION_ERROR", detail: "not set" };
  try {
    const url = new URL(raw);
    if (!/^postgres(ql)?:$/.test(url.protocol)) {
      return { ok: false, code: "DATABASE_CONFIGURATION_ERROR", detail: "must be a postgres:// or postgresql:// URL" };
    }
    // Host and database name are structural, not secrets; credentials are not read.
    return {
      ok: true,
      hostPresent: url.hostname.length > 0,
      databasePresent: url.pathname.replace(/^\//, "").length > 0,
      sslmode: url.searchParams.get("sslmode") ?? "(driver default)",
      poolerLike: /(pooler|pgbouncer|supabase|neon|railway|render)/i.test(url.hostname)
    };
  } catch {
    return { ok: false, code: "DATABASE_CONFIGURATION_ERROR", detail: "not a valid URL" };
  }
}

function main() {
  loadEnv();

  const secret = process.env.AUTH_SECRET?.trim() || process.env.SESSION_SECRET?.trim();
  const usingLegacySecret = !process.env.AUTH_SECRET?.trim() && present("SESSION_SECRET");

  const checks = {
    database: checkDatabaseUrl(),
    appUrl: checkAppUrl(),
    authSecret: {
      ok: Boolean(secret) && (secret?.length ?? 0) >= 32,
      code: !secret ? "AUTH_SECRET_MISSING" : (secret.length < 32 ? "AUTH_SECRET_INVALID" : undefined),
      source: present("AUTH_SECRET") ? "AUTH_SECRET" : usingLegacySecret ? "SESSION_SECRET" : "none",
      strength: lengthClass(secret)
    },
    email: {
      ok: present("SMTP_HOST") && present("SMTP_USER") && present("SMTP_PASSWORD"),
      code: "EMAIL_DELIVERY_ERROR",
      configured: {
        SMTP_HOST: present("SMTP_HOST"),
        SMTP_USER: present("SMTP_USER"),
        SMTP_PASSWORD: present("SMTP_PASSWORD"),
        SMTP_FROM: present("SMTP_FROM")
      }
    },
    googleOAuth: {
      ok: present("GOOGLE_CLIENT_ID") && present("GOOGLE_CLIENT_SECRET"),
      code: "GOOGLE_OAUTH_CONFIGURATION_ERROR",
      publiclyEnabled: process.env.NEXT_PUBLIC_GOOGLE_OAUTH_ENABLED === "true",
      configured: { GOOGLE_CLIENT_ID: present("GOOGLE_CLIENT_ID"), GOOGLE_CLIENT_SECRET: present("GOOGLE_CLIENT_SECRET") }
    },
    optional: {
      SECRETS_ENCRYPTION_KEY: present("SECRETS_ENCRYPTION_KEY"),
      HEALTH_DIAGNOSTICS_KEY: present("HEALTH_DIAGNOSTICS_KEY"),
      REQUIRE_EMAIL_VERIFICATION: process.env.REQUIRE_EMAIL_VERIFICATION ?? "(default: required)",
      DATABASE_SSL: process.env.DATABASE_SSL ?? "(driver default)"
    }
  };

  const blocking = [];
  if (!checks.database.ok) blocking.push({ area: "database", ...checks.database });
  if (!checks.appUrl.ok) blocking.push({ area: "appUrl", ...checks.appUrl });
  if (!checks.authSecret.ok) blocking.push({ area: "authSecret", ...checks.authSecret });

  const warnings = [];
  if (!checks.email.ok) {
    warnings.push({
      area: "email",
      code: "EMAIL_DELIVERY_ERROR",
      message: "Verification and password-reset emails will fail in production."
    });
  }
  if (checks.googleOAuth.publiclyEnabled && !checks.googleOAuth.ok) {
    warnings.push({
      area: "googleOAuth",
      code: "GOOGLE_OAUTH_CONFIGURATION_ERROR",
      message: "Google sign-in is advertised but its credentials are incomplete."
    });
  }
  if (usingLegacySecret) {
    warnings.push({
      area: "authSecret",
      message: "Using legacy SESSION_SECRET; prefer AUTH_SECRET."
    });
  }

  const result = {
    ok: blocking.length === 0,
    blocking,
    warnings,
    checks,
    nextSteps:
      blocking.length === 0
        ? ["Run `npm run db:verify` to confirm migrations, then exercise GET /api/health/auth."]
        : [
            "Set the missing variables in the deployment (Vercel → Project → Settings → Environment Variables).",
            "Never commit secret values; this script only reports presence and shape."
          ]
  };

  console.log(JSON.stringify(result, null, 2));
  process.exit(blocking.length === 0 ? 0 : 1);
}

main();
