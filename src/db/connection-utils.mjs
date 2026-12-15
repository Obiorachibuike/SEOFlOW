/**
 * Centralized PostgreSQL / Neon connection configuration, SSL normalization,
 * pooled-vs-direct URL resolution, and evidence-based error classification.
 *
 * Shared by both the Next.js runtime (`src/db/index.ts`, `src/lib/errors.ts`),
 * Drizzle Kit (`drizzle.config.ts`), and standalone Node release/diagnostic
 * scripts (`scripts/run-migrations.mjs`, `scripts/verify-migrations.mjs`,
 * `scripts/verify-auth-config.mjs`).
 *
 * Security invariants:
 * - Never returns or logs passwords, usernames, raw URLs, or full hostnames
 *   inside diagnostic summaries or error actions.
 * - Never weakens TLS certificate verification by default.
 * - Never injects PgBouncer-incompatible startup parameters (`statement_timeout`,
 *   `options=-c search_path=...`) into pooled connection startup packets.
 */

import { randomUUID } from "node:crypto";

const NEON_HOST_PATTERN = /\.neon\.tech$/i;
const NEON_POOLED_HOST_PATTERN = /-pooler(?:\.|$)/i;
const SUPABASE_POOLER_HOST_PATTERN = /\.pooler\.supabase\.com$/i;
const GENERIC_POOLER_HOST_PATTERN = /(^|[.-])(pooler|pgbouncer)([.-]|$)/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export const PG_DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME"]);
export const PG_NETWORK_CODES = new Set([
  "08000", "08001", "08003", "08004", "08006", "08007",
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN",
  "57P01", "57P02", "57P03"
]);
export const PG_SSL_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC"
]);
export const PG_PROTOCOL_CODES = new Set(["08P01"]);
export const PG_POOLER_INCOMPATIBLE_SQLSTATES = new Set(["42P05", "26000"]);
export const PG_TIMEOUT_CODES = new Set(["ETIMEDOUT", "CONNECT_TIMEOUT", "57014", "57P05", "55P03"]);
export const PG_POOL_CODES = new Set(["53300", "53400"]);
export const PG_AUTHENTICATION_CODES = new Set(["28P01", "28000"]);
export const PG_PERMISSION_CODES = new Set(["42501"]);
export const PG_CONFIGURATION_CODES = new Set(["3D000"]);
export const PG_TABLE_MISSING_CODES = new Set(["42P01"]);
export const PG_COLUMN_MISSING_CODES = new Set(["42703"]);
export const PG_SCHEMA_CODES = new Set([
  "3F000", "42P02", "42704", "42883", "42809", "42P07", "42P10"
]);
export const PG_CONSTRAINT_CODES = new Set(["23502", "23503", "23505", "23514", "23P01"]);

const MAX_CAUSE_DEPTH = 6;

export function isSqlState(code) {
  if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) return false;
  // PostgreSQL SQLSTATE classes are 00-58 (including alphanumeric classes like
  // 0A, 2F, 3D, 3F) plus F0 (config file), HV (FDW), P0 (PL/pgSQL), XX (internal).
  // Node/POSIX errno codes like EAUTH/EPIPE start with 'E' and are excluded.
  return /^[0-5][0-9A-Z]/.test(code) || /^(F0|HV|P0|XX)/.test(code);
}

export function isNeonHost(hostname) {
  return typeof hostname === "string" && NEON_HOST_PATTERN.test(hostname.trim());
}

export function isNeonPooledHost(hostname) {
  if (!isNeonHost(hostname)) return false;
  const firstLabel = hostname.trim().split(".")[0] ?? "";
  return NEON_POOLED_HOST_PATTERN.test(firstLabel);
}

export function isLocalHost(hostname) {
  return typeof hostname === "string" && LOCAL_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Detect whether a parsed PostgreSQL URL routes through a connection pooler
 * (Neon PgBouncer `-pooler`, Supabase pooler, or explicit `pgbouncer=true`).
 */
export function isPoolerEndpoint(parsedUrl) {
  const hostname = parsedUrl.hostname.trim().toLowerCase();
  if (isNeonPooledHost(hostname)) return true;
  if (SUPABASE_POOLER_HOST_PATTERN.test(hostname)) return true;
  if (hostname.endsWith(".supabase.co") && parsedUrl.port === "6543") return true;
  if (parsedUrl.port === "6432") return true;
  if (parsedUrl.searchParams.get("pgbouncer")?.trim().toLowerCase() === "true") return true;
  if (GENERIC_POOLER_HOST_PATTERN.test(hostname)) return true;
  return false;
}

/**
 * Strip `-pooler` from a Neon endpoint hostname to obtain its canonical
 * direct endpoint identity for pooled-vs-direct consistency comparison.
 */
export function canonicalNeonHost(hostname) {
  const trimmed = hostname.trim().toLowerCase();
  if (!isNeonHost(trimmed)) return trimmed;
  const labels = trimmed.split(".");
  labels[0] = labels[0].replace(/-pooler$/i, "");
  return labels.join(".");
}

export function getEffectiveSslMode(parsedUrl) {
  // pg-connection-string processes query params in order, so the last sslmode wins.
  const values = parsedUrl.searchParams.getAll("sslmode");
  if (values.length === 0) return null;
  const last = values[values.length - 1]?.trim().toLowerCase();
  return last || null;
}

/**
 * Parse and validate a PostgreSQL connection string without ever throwing
 * raw URL contents or credentials.
 */
export function parseDatabaseUrl(rawValue, envName = "DATABASE_URL") {
  const trimmed = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!trimmed) {
    return {
      ok: false,
      code: "DATABASE_ENV_VAR_MISSING",
      category: "configuration",
      envName,
      reason: `${envName} is not set`,
      action: `Set ${envName} in the deployment environment before connecting to PostgreSQL.`
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "DATABASE_INVALID_URL",
      category: "configuration",
      envName,
      reason: `${envName} is not a valid URL`,
      action: `Verify that ${envName} is a properly URL-encoded postgres:// or postgresql:// connection string.`
    };
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return {
      ok: false,
      code: "DATABASE_INVALID_URL",
      category: "configuration",
      envName,
      reason: `${envName} must use the postgres:// or postgresql:// protocol`,
      action: `Update ${envName} to use a postgres:// or postgresql:// PostgreSQL connection string.`
    };
  }

  if (!parsed.hostname) {
    return {
      ok: false,
      code: "DATABASE_INVALID_URL",
      category: "configuration",
      envName,
      reason: `${envName} is missing a database host`,
      action: `Update ${envName} to include a valid PostgreSQL hostname.`
    };
  }

  const hostname = parsed.hostname.trim();
  const neon = isNeonHost(hostname);
  const pooled = isPoolerEndpoint(parsed);
  const local = isLocalHost(hostname);
  const databaseName = parsed.pathname.replace(/^\//, "").trim() || null;
  const sslmode = getEffectiveSslMode(parsed);
  const hasChannelBinding = parsed.searchParams.has("channel_binding");
  const hasUselibpqcompat = parsed.searchParams.get("uselibpqcompat")?.trim().toLowerCase() === "true";
  const hostKind = neon
    ? pooled
      ? "neon-pooled"
      : "neon-direct"
    : pooled
      ? "pooled"
      : local
        ? "local"
        : "direct";

  return {
    ok: true,
    connectionString: trimmed,
    envName,
    parsed,
    meta: {
      envName,
      hostKind,
      isNeon: neon,
      isPooled: pooled,
      isLocal: local,
      sslmode,
      hasChannelBinding,
      hasUselibpqcompat,
      hasDatabaseName: Boolean(databaseName)
    }
  };
}

/**
 * Compare a pooled runtime URL and a direct migration URL to verify they point
 * to the same Neon endpoint (project + branch) and database. Returns only safe
 * booleans — never hostnames, roles, or database names.
 */
export function comparePooledAndDirectTargets(runtimeParsed, migrationParsed) {
  const runtimeHost = canonicalNeonHost(runtimeParsed.hostname);
  const migrationHost = canonicalNeonHost(migrationParsed.hostname);
  const runtimeDb = runtimeParsed.pathname.replace(/^\//, "").trim();
  const migrationDb = migrationParsed.pathname.replace(/^\//, "").trim();
  const runtimeUser = decodeURIComponent(runtimeParsed.username || "");
  const migrationUser = decodeURIComponent(migrationParsed.username || "");

  const bothNeon = isNeonHost(runtimeParsed.hostname) && isNeonHost(migrationParsed.hostname);
  const endpointMatches = runtimeHost === migrationHost;
  const databaseMatches = !runtimeDb || !migrationDb || runtimeDb === migrationDb;
  const roleMatches = !runtimeUser || !migrationUser || runtimeUser === migrationUser;

  return {
    bothNeon,
    endpointMatches,
    databaseMatches,
    roleMatches,
    compatible: (!bothNeon || endpointMatches) && databaseMatches
  };
}

/**
 * Resolve the application runtime PostgreSQL connection URL.
 * Always reads DATABASE_URL and never falls back to DATABASE_URL_UNPOOLED so
 * ordinary serverless traffic cannot accidentally exhaust direct connections.
 */
export function resolveRuntimeDatabaseUrl(env = process.env) {
  return parseDatabaseUrl(env.DATABASE_URL, "DATABASE_URL");
}

/**
 * Resolve the direct PostgreSQL connection URL for migrations and Drizzle Kit.
 *
 * - Production (`requireUnpooled: true`, or `VERCEL_ENV === "production"` /
 *   `NODE_ENV === "production"`): strictly requires `DATABASE_URL_UNPOOLED` and
 *   refuses pooled endpoints (`-pooler` / PgBouncer). Never silently falls back
 *   to pooled `DATABASE_URL`.
 * - Non-production (local dev / CI): prefers `DATABASE_URL_UNPOOLED`; falls back
 *   to `DATABASE_URL` ONLY when `DATABASE_URL` is a direct (non-pooled) endpoint.
 * - When both `DATABASE_URL` and `DATABASE_URL_UNPOOLED` are set for Neon, verifies
 *   that both target the same Neon endpoint (project/branch) and database.
 */
export function resolveMigrationDatabaseUrl(env = process.env, options = {}) {
  const requireUnpooled =
    options.requireUnpooled ??
    (env.VERCEL_ENV === "production" || env.NODE_ENV === "production");

  const rawUnpooled = env.DATABASE_URL_UNPOOLED?.trim();
  const rawRuntime = env.DATABASE_URL?.trim();

  if (rawUnpooled) {
    const parsedUnpooled = parseDatabaseUrl(rawUnpooled, "DATABASE_URL_UNPOOLED");
    if (!parsedUnpooled.ok) return parsedUnpooled;

    if (parsedUnpooled.meta.isPooled) {
      return {
        ok: false,
        code: "DATABASE_POOLER_INCOMPATIBLE",
        category: "configuration",
        envName: "DATABASE_URL_UNPOOLED",
        meta: parsedUnpooled.meta,
        reason: "DATABASE_URL_UNPOOLED points to a pooled endpoint",
        action:
          "Configure DATABASE_URL_UNPOOLED with your Neon direct (unpooled) connection string without '-pooler' in the hostname."
      };
    }

    let targetComparison = null;
    if (rawRuntime) {
      const parsedRuntime = parseDatabaseUrl(rawRuntime, "DATABASE_URL");
      if (parsedRuntime.ok) {
        targetComparison = comparePooledAndDirectTargets(parsedRuntime.parsed, parsedUnpooled.parsed);
        if (!targetComparison.compatible) {
          const mismatches = [];
          if (!targetComparison.endpointMatches) mismatches.push("endpoint_or_branch");
          if (!targetComparison.databaseMatches) mismatches.push("database");
          return {
            ok: false,
            code: "DATABASE_CONFIGURATION_ERROR",
            category: "configuration",
            envName: "DATABASE_URL_UNPOOLED",
            meta: parsedUnpooled.meta,
            reason: `DATABASE_URL and DATABASE_URL_UNPOOLED do not point to the same PostgreSQL target (${mismatches.join(", ")})`,
            diagnostics: {
              mismatches,
              endpointMatches: targetComparison.endpointMatches,
              databaseMatches: targetComparison.databaseMatches,
              roleMatches: targetComparison.roleMatches
            },
            action:
              "Ensure DATABASE_URL (pooled) and DATABASE_URL_UNPOOLED (direct) reference the same Neon project, branch, and database."
          };
        }
      }
    }

    return {
      ...parsedUnpooled,
      targetComparison
    };
  }

  if (requireUnpooled) {
    const runtimeCheck = rawRuntime ? parseDatabaseUrl(rawRuntime, "DATABASE_URL") : null;
    const runtimeIsPooled = Boolean(runtimeCheck?.ok && runtimeCheck.meta.isPooled);
    return {
      ok: false,
      code: "DATABASE_ENV_VAR_MISSING",
      category: "configuration",
      envName: "DATABASE_URL_UNPOOLED",
      reason: "DATABASE_URL_UNPOOLED is not set for production migrations",
      diagnostics: {
        requiredEnvVar: "DATABASE_URL_UNPOOLED",
        runtimeDatabaseUrlSet: Boolean(rawRuntime),
        runtimeDatabaseUrlIsPooled: runtimeIsPooled
      },
      action:
        "Configure DATABASE_URL_UNPOOLED in Vercel Production environment variables with your Neon direct (unpooled) connection string. Production migrations will not fall back to the pooled DATABASE_URL."
    };
  }

  if (!rawRuntime) {
    return {
      ok: false,
      code: "DATABASE_ENV_VAR_MISSING",
      category: "configuration",
      envName: "DATABASE_URL_UNPOOLED",
      reason: "Neither DATABASE_URL_UNPOOLED nor DATABASE_URL is set",
      action:
        "Set DATABASE_URL_UNPOOLED (for Neon/managed direct migrations) or a local direct DATABASE_URL."
    };
  }

  const parsedRuntime = parseDatabaseUrl(rawRuntime, "DATABASE_URL");
  if (!parsedRuntime.ok) return parsedRuntime;

  if (parsedRuntime.meta.isPooled) {
    return {
      ok: false,
      code: "DATABASE_POOLER_INCOMPATIBLE",
      category: "configuration",
      envName: "DATABASE_URL",
      meta: parsedRuntime.meta,
      reason: "DATABASE_URL points to a pooled endpoint and DATABASE_URL_UNPOOLED is not set",
      action:
        "Migrations require a direct PostgreSQL connection. Set DATABASE_URL_UNPOOLED to your Neon direct connection string (without '-pooler')."
    };
  }

  return {
    ...parsedRuntime,
    targetComparison: null
  };
}

/**
 * Resolve the connection string for read-only verification (`db:verify`).
 * Prefers DATABASE_URL_UNPOOLED when present, and safely accepts pooled
 * DATABASE_URL because read-only verification avoids unsupported startup params.
 */
export function resolveVerificationDatabaseUrl(env = process.env) {
  if (env.DATABASE_URL_UNPOOLED?.trim()) {
    return parseDatabaseUrl(env.DATABASE_URL_UNPOOLED, "DATABASE_URL_UNPOOLED");
  }
  return parseDatabaseUrl(env.DATABASE_URL, "DATABASE_URL");
}

/**
 * Resolve TLS/SSL settings and produce a conflict-free connection string for
 * `node-postgres` (`pg`).
 *
 * Why both URL normalization and `ssl` are returned together:
 * 1. In `pg/lib/connection-parameters.js`, `parse(config.connectionString)`
 *    overwrites `config.ssl` whenever `sslmode` exists in the URL. Stripping
 *    `sslmode` when `DATABASE_CA_CERT` or `DATABASE_SSL` override is configured
 *    prevents conflicting SSL settings from silently overriding operator config.
 * 2. In `pg-connection-string` v2.x, `sslmode=require`, `prefer`, and `verify-ca`
 *    (without `uselibpqcompat=true`) are aliases for `verify-full` and emit a
 *    deprecation SECURITY WARNING because `pg` v9 will weaken them. Normalizing
 *    those aliased modes to `sslmode=verify-full` preserves full certificate +
 *    hostname verification across upgrades and removes the noisy warning.
 * 3. Certificate verification is NEVER disabled by default.
 */
export function prepareConnectionUrlAndSsl(connectionString, env = process.env) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    return {
      connectionString,
      ssl: resolveSslOnly(connectionString, env),
      effectiveSslMode: "unknown"
    };
  }

  const override = env.DATABASE_SSL?.trim().toLowerCase();
  const caCert = env.DATABASE_CA_CERT?.trim();
  const hostname = url.hostname.trim();
  const isProd = env.NODE_ENV === "production" || env.VERCEL_ENV === "production";

  const stripSslParams = () => {
    url.searchParams.delete("sslmode");
    url.searchParams.delete("ssl");
    url.searchParams.delete("uselibpqcompat");
  };

  if (override === "disable") {
    stripSslParams();
    return {
      connectionString: url.toString(),
      ssl: false,
      effectiveSslMode: "disable"
    };
  }

  if (override === "no-verify") {
    stripSslParams();
    return {
      connectionString: url.toString(),
      ssl: { rejectUnauthorized: false },
      effectiveSslMode: "no-verify"
    };
  }

  if (caCert) {
    stripSslParams();
    return {
      connectionString: url.toString(),
      ssl: { ca: caCert, rejectUnauthorized: true },
      effectiveSslMode: "verify-ca-custom"
    };
  }

  const sslmode = getEffectiveSslMode(url);
  const uselibpqcompat = url.searchParams.get("uselibpqcompat")?.trim().toLowerCase() === "true";

  if (sslmode) {
    if (!uselibpqcompat && (sslmode === "require" || sslmode === "prefer" || sslmode === "verify-ca")) {
      url.searchParams.delete("sslmode");
      url.searchParams.set("sslmode", "verify-full");
      return {
        connectionString: url.toString(),
        ssl: undefined,
        effectiveSslMode: "verify-full"
      };
    }
    return {
      connectionString: url.toString(),
      ssl: undefined,
      effectiveSslMode: sslmode
    };
  }

  if (isNeonHost(hostname) || isProd || override === "require" || override === "verify-full") {
    return {
      connectionString: url.toString(),
      ssl: { rejectUnauthorized: true },
      effectiveSslMode: "verify-full"
    };
  }

  return {
    connectionString: url.toString(),
    ssl: undefined,
    effectiveSslMode: "driver-default"
  };
}

/**
 * Legacy helper returning only the `PoolConfig["ssl"]` value for callers that
 * inspect SSL settings directly.
 */
export function resolveSslOnly(connectionString, env = process.env) {
  const override = env.DATABASE_SSL?.trim().toLowerCase();
  if (override === "disable") return false;
  if (override === "no-verify") return { rejectUnauthorized: false };

  const caCert = env.DATABASE_CA_CERT?.trim();
  if (caCert) {
    return { ca: caCert, rejectUnauthorized: true };
  }

  let parsed = null;
  try {
    parsed = new URL(connectionString);
  } catch {
    parsed = null;
  }

  if (parsed && getEffectiveSslMode(parsed)) {
    return undefined;
  }

  const isProd = env.NODE_ENV === "production" || env.VERCEL_ENV === "production";
  if ((parsed && isNeonHost(parsed.hostname)) || isProd || override === "require" || override === "verify-full") {
    return { rejectUnauthorized: true };
  }

  return undefined;
}

/**
 * Build a `pg.Client` configuration for direct database migrations.
 *
 * Never passes `statement_timeout` or `-c search_path=public` as startup packet
 * parameters (even on direct connections, setting them via `set_config` after
 * connect avoids startup handshake incompatibilities cleanly).
 */
export function buildMigrationClientConfig(connectionString, env = process.env) {
  const { connectionString: normalizedUrl, ssl, effectiveSslMode } = prepareConnectionUrlAndSsl(connectionString, env);
  return {
    clientConfig: {
      connectionString: normalizedUrl,
      ssl,
      connectionTimeoutMillis: 15_000,
      query_timeout: 610_000,
      application_name: "seoflow-release-migrations"
    },
    effectiveSslMode
  };
}

/**
 * Build a `pg.Pool` configuration for read-only verification (`db:verify`).
 * Safe against both direct and pooled (PgBouncer / Neon `-pooler`) endpoints:
 * omits `options` and `statement_timeout` startup parameters completely.
 */
export function buildVerificationPoolConfig(connectionString, env = process.env) {
  const { connectionString: normalizedUrl, ssl, effectiveSslMode } = prepareConnectionUrlAndSsl(connectionString, env);
  return {
    poolConfig: {
      connectionString: normalizedUrl,
      ssl,
      max: 1,
      connectionTimeoutMillis: 15_000,
      query_timeout: 15_000,
      allowExitOnIdle: true,
      application_name: "seoflow-readonly-schema-check"
    },
    effectiveSslMode
  };
}

// ---------------------------------------------------------------------------
// Evidence-based error extraction & classification
// ---------------------------------------------------------------------------

export function collectErrorCauseChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);
    }
    chain.push(current);
    if (typeof current !== "object") break;
    current = current.cause ?? current.originalError ?? current.driverError;
  }
  return chain;
}

export function extractErrorCodes(error) {
  let sqlState;
  let driverCode;
  for (const item of collectErrorCauseChain(error)) {
    const code = item && typeof item === "object" ? item.code : undefined;
    if (typeof code !== "string" || code.length === 0) continue;
    if (!sqlState && isSqlState(code)) {
      sqlState = code;
    } else if (!driverCode && !isSqlState(code)) {
      driverCode = code;
    }
  }
  return { sqlState, driverCode, primaryCode: sqlState ?? driverCode };
}

export function extractCombinedErrorMessage(error) {
  return collectErrorCauseChain(error)
    .map((item) => (item instanceof Error ? item.message : typeof item === "string" ? item : ""))
    .filter((message) => message.length > 0)
    .join(" | ");
}

export function isDrizzleErrorChain(error) {
  for (const item of collectErrorCauseChain(error)) {
    const name = item && typeof item === "object" ? item.name : undefined;
    if (typeof name === "string" && /^(Drizzle(Query)?Error|QueryFailedError|PgQueryError)$/.test(name)) {
      return true;
    }
  }
  return /failed query:/i.test(extractCombinedErrorMessage(error));
}

function looksLikePoolerIncompatibility(message, sqlState) {
  if (/unsupported startup parameter|pgbouncer|please use unpooled connection|in transaction pooling mode|prepared statement "[^"]+" (already exists|does not exist)/i.test(message)) {
    return true;
  }
  if (sqlState && PG_POOLER_INCOMPATIBLE_SQLSTATES.has(sqlState) && /prepared statement/i.test(message)) {
    return true;
  }
  return false;
}

function looksLikeSslError(message, driverCode) {
  if (driverCode && (PG_SSL_CODES.has(driverCode) || /^ERR_(TLS|SSL)_/.test(driverCode))) {
    return true;
  }
  return /(server does not support ssl|ssl connection is required|sslmode|self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate has expired|hostname\/ip does not match certificate|tls handshake|wrong version number|ssl\/tls)/i.test(
    message
  );
}

function looksLikeDnsError(message, driverCode) {
  if (driverCode && PG_DNS_CODES.has(driverCode)) return true;
  return /\bgetaddrinfo\b|\bENOTFOUND\b|\bEAI_AGAIN\b/i.test(message);
}

function looksLikeMissingMigrationHistory(message, operation) {
  if (/__drizzle_migrations|schema "(drizzle|seoflow)" does not exist/i.test(message)) {
    return true;
  }
  if (
    operation === "migration.verify_history" ||
    operation === "verify.migration_history" ||
    operation === "database.migration_history"
  ) {
    return /relation .* does not exist|schema .* does not exist/i.test(message);
  }
  return false;
}

function looksLikeAuthFailure(message) {
  return /(password authentication failed|no pg_hba\.conf entry|role "[^"]+" does not exist|authentication failed for user|sasl authentication failed)/i.test(
    message
  );
}

function looksLikeTimeout(message) {
  return /(timeout|timed out|etimedout|statement timeout|lock timeout|canceling statement due to (statement|lock) timeout)/i.test(
    message
  );
}

function looksLikePoolExhaustion(message) {
  return /(too many clients already|too many connections|remaining connection slots|no more connections allowed)/i.test(
    message
  );
}

function looksLikeMissingTable(message) {
  return /(relation "[^"]+" does not exist|table "[^"]+" does not exist|relation .* does not exist|table .* does not exist)/i.test(
    message
  );
}

function looksLikeMissingColumn(message) {
  return /(column "[^"]+" does not exist|column .* does not exist)/i.test(message);
}

function looksLikePermissionFailure(message) {
  return /(permission denied|must be owner of|insufficient privilege)/i.test(message);
}

function looksLikeSchemaMismatch(error, message) {
  for (const item of collectErrorCauseChain(error)) {
    const name = item && typeof item === "object" ? item.name : undefined;
    if (typeof name === "string" && /schemamismatch/i.test(name)) return true;
  }
  return /(schema.*mismatch|unexpected-required-column|missing-table|missing-column)/i.test(message);
}

/**
 * Classify any database/migration failure into a rich, safe, actionable
 * diagnostic record preserving the original SQLSTATE and a unique reference ID.
 */
export function classifyDatabaseFailure(error, options = {}) {
  const operation = options.operation ?? "database";
  const context = options.context ?? "runtime";
  const referenceId = options.referenceId ?? randomUUID();
  const { sqlState, driverCode, primaryCode } = extractErrorCodes(error);
  const message = extractCombinedErrorMessage(error);

  const safeDiagnostics = {
    ...(options.meta
      ? {
          connectionSource: options.meta.envName,
          hostKind: options.meta.hostKind,
          isPooled: options.meta.isPooled,
          sslMode: options.meta.sslmode ?? options.effectiveSslMode ?? "default"
        }
      : {})
  };

  const build = (code, category, reason, action, retryable = false) => ({
    code,
    category,
    operation,
    referenceId,
    retryable,
    ...(sqlState ? { sqlState } : {}),
    ...(driverCode ? { driverCode } : {}),
    diagnostics: {
      ...safeDiagnostics,
      reason
    },
    action
  });

  // 1. Pooler incompatibilities (e.g., Neon PgBouncer 08P01 unsupported startup parameter)
  if (
    looksLikePoolerIncompatibility(message, sqlState) ||
    (sqlState === "08P01" && options.meta?.isPooled)
  ) {
    return build(
      "DATABASE_POOLER_INCOMPATIBLE",
      "configuration",
      "pooler_incompatible",
      "The connection pooler rejected an unsupported startup parameter or session feature (SQLSTATE 08P01). Use DATABASE_URL_UNPOOLED (Neon direct connection) for migrations and omit unsupported startup parameters on pooled connections.",
      false
    );
  }

  // 2. SSL / TLS handshake or certificate verification failures
  if (looksLikeSslError(message, driverCode)) {
    return build(
      "DATABASE_SSL_ERROR",
      "connection",
      "ssl_tls_failure",
      "TLS/SSL verification or handshake with PostgreSQL failed. Ensure the connection string uses sslmode=verify-full (or sslmode=require for Neon) without conflicting DATABASE_SSL/DATABASE_CA_CERT overrides.",
      false
    );
  }

  // 3. DNS resolution failures
  if (looksLikeDnsError(message, driverCode)) {
    return build(
      "DATABASE_DNS_ERROR",
      "connection",
      "dns_resolution_failed",
      "The PostgreSQL hostname could not be resolved via DNS. Verify the Neon endpoint hostname in DATABASE_URL / DATABASE_URL_UNPOOLED and ensure the Neon project/branch is active.",
      true
    );
  }

  // 4. PostgreSQL protocol violations (08P01 not already identified as pooler incompatibility)
  if (sqlState && PG_PROTOCOL_CODES.has(sqlState)) {
    return build(
      "DATABASE_PROTOCOL_ERROR",
      "database",
      "protocol_violation",
      "PostgreSQL reported a wire protocol violation (SQLSTATE 08P01). If using Neon, verify whether a pooled (-pooler) endpoint received unsupported startup parameters or switch migrations to the direct DATABASE_URL_UNPOOLED endpoint.",
      false
    );
  }

  // 5. Missing migration history table (`drizzle.__drizzle_migrations`)
  if (
    ((sqlState && (PG_TABLE_MISSING_CODES.has(sqlState) || sqlState === "3F000")) ||
      looksLikeMissingTable(message)) &&
    looksLikeMissingMigrationHistory(message, operation)
  ) {
    return build(
      "DATABASE_MIGRATION_HISTORY_MISSING",
      "schema",
      "migration_history_missing",
      "The Drizzle migration history table (drizzle.__drizzle_migrations) is missing. Run `npm run db:migrate` against DATABASE_URL_UNPOOLED to initialize and track migrations.",
      false
    );
  }

  // 6. Explicit schema mismatch errors
  if (looksLikeSchemaMismatch(error, message)) {
    return build(
      "DATABASE_SCHEMA_ERROR",
      "schema",
      "schema_mismatch",
      "The database schema does not match the committed Drizzle migration manifest. Inspect schema drift with `npm run db:verify`.",
      false
    );
  }

  // 7. Missing database tables (42P01)
  if ((sqlState && PG_TABLE_MISSING_CODES.has(sqlState)) || looksLikeMissingTable(message)) {
    return build(
      "DATABASE_TABLE_MISSING",
      "schema",
      "undefined_table",
      "A required database table is missing (SQLSTATE 42P01). Apply pending Drizzle migrations using `npm run db:migrate` with DATABASE_URL_UNPOOLED.",
      false
    );
  }

  // 8. Missing columns (42703)
  if ((sqlState && PG_COLUMN_MISSING_CODES.has(sqlState)) || looksLikeMissingColumn(message)) {
    return build(
      "DATABASE_COLUMN_MISSING",
      "schema",
      "undefined_column",
      "A required database column is missing (SQLSTATE 42703). Apply pending Drizzle migrations using `npm run db:migrate` with DATABASE_URL_UNPOOLED.",
      false
    );
  }

  // 9. Database timeouts (connect, statement, lock)
  if ((primaryCode && PG_TIMEOUT_CODES.has(primaryCode)) || looksLikeTimeout(message)) {
    return build(
      "DATABASE_TIMEOUT_ERROR",
      "timeout",
      sqlState === "55P03" ? "lock_timeout" : "timeout",
      "The PostgreSQL connection, lock acquisition, or statement timed out. Check Neon compute availability, long-running locks, and retry.",
      true
    );
  }

  // 10. Connection pool exhaustion
  if ((sqlState && PG_POOL_CODES.has(sqlState)) || looksLikePoolExhaustion(message)) {
    return build(
      "DATABASE_POOL_EXHAUSTED",
      "pool",
      "pool_exhausted",
      "PostgreSQL rejected the connection because connection slots are exhausted. Ensure application traffic uses the pooled DATABASE_URL (-pooler) and review PG_POOL_MAX.",
      true
    );
  }

  // 11. PostgreSQL authentication failures (28P01, 28000)
  if ((sqlState && PG_AUTHENTICATION_CODES.has(sqlState)) || looksLikeAuthFailure(message)) {
    return build(
      "DATABASE_AUTHENTICATION_ERROR",
      "database",
      "database_authentication",
      "PostgreSQL rejected the database credentials (SQLSTATE 28P01/28000). Verify the username and password in DATABASE_URL / DATABASE_URL_UNPOOLED against Neon.",
      false
    );
  }

  // 12. Insufficient database permissions (42501)
  if ((sqlState && PG_PERMISSION_CODES.has(sqlState)) || looksLikePermissionFailure(message)) {
    return build(
      "DATABASE_PERMISSION_ERROR",
      "permission",
      "insufficient_privilege",
      "The PostgreSQL role lacks required privileges (SQLSTATE 42501). Ensure the migration role can create/use the `drizzle` schema and apply DDL in `public`.",
      false
    );
  }

  // 13. Invalid catalog / database does not exist (3D000)
  if (sqlState && PG_CONFIGURATION_CODES.has(sqlState)) {
    return build(
      "DATABASE_CONFIGURATION_ERROR",
      "configuration",
      "invalid_catalog_name",
      "The target PostgreSQL database specified in the connection string does not exist (SQLSTATE 3D000). Verify the database name in DATABASE_URL / DATABASE_URL_UNPOOLED.",
      false
    );
  }

  // 14. Network connection failures
  if (primaryCode && PG_NETWORK_CODES.has(primaryCode)) {
    return build(
      "DATABASE_CONNECTION_ERROR",
      "connection",
      "network_connection_failed",
      "Could not establish a network connection to PostgreSQL. Verify host reachability, Neon compute status, firewall/IP allowlists, and retry.",
      true
    );
  }

  // 15. Schema object errors (3F000, 42P07, etc.)
  if (sqlState && PG_SCHEMA_CODES.has(sqlState)) {
    if (context === "migration" && operation === "migration.apply") {
      return build(
        "DATABASE_MIGRATION_ERROR",
        "database",
        "drizzle_migration_ddl_error",
        "A Drizzle ORM migration DDL statement failed against the existing schema. Inspect migration history and schema state with `npm run db:verify` before retrying.",
        false
      );
    }
    return build(
      "DATABASE_SCHEMA_ERROR",
      "schema",
      "schema_object_error",
      "PostgreSQL reported a schema object error. Verify the schema and migration history with `npm run db:verify`.",
      false
    );
  }

  // 16. Constraint violations
  if (sqlState && PG_CONSTRAINT_CODES.has(sqlState)) {
    return build(
      "DATABASE_CONSTRAINT_ERROR",
      "database",
      "constraint_violation",
      "PostgreSQL rejected the write due to a constraint violation.",
      false
    );
  }

  // 17. Migration execution / Drizzle ORM migration failures
  if (context === "migration") {
    return build(
      "DATABASE_MIGRATION_ERROR",
      "database",
      isDrizzleErrorChain(error) ? "drizzle_migration_error" : "migration_execution_error",
      "Drizzle ORM migration execution failed and the release was stopped safely before serving traffic. Inspect the correlated log for this reference ID.",
      false
    );
  }

  // 18. Other PostgreSQL SQLSTATEs
  if (sqlState) {
    return build(
      "DATABASE_QUERY_ERROR",
      "query",
      "postgres_query_error",
      "PostgreSQL reported a query error. Review structured logs for this reference ID and SQLSTATE.",
      false
    );
  }

  // 19. Drizzle ORM errors without SQLSTATE
  if (isDrizzleErrorChain(error)) {
    return build(
      "ORM_QUERY_ERROR",
      "orm",
      "orm_query",
      "Drizzle ORM reported a query execution failure. Review structured logs for this reference ID.",
      false
    );
  }

  return build(
    "DATABASE_QUERY_ERROR",
    "database",
    "unknown_database_error",
    "A database operation failed unexpectedly. Review structured logs for this reference ID.",
    false
  );
}
