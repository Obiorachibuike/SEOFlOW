import type { ClientConfig, PoolConfig } from "pg";

export type EnvLike = Record<string, string | undefined>;

export type DatabaseHostKind = "neon-pooled" | "neon-direct" | "pooled" | "direct" | "local";

export type DatabaseUrlMeta = {
  envName: string;
  hostKind: DatabaseHostKind;
  isNeon: boolean;
  isPooled: boolean;
  isLocal: boolean;
  sslmode: string | null;
  hasChannelBinding: boolean;
  hasUselibpqcompat: boolean;
  hasDatabaseName: boolean;
};

export type TargetComparison = {
  bothNeon: boolean;
  endpointMatches: boolean;
  databaseMatches: boolean;
  roleMatches: boolean;
  compatible: boolean;
};

export type ParsedDatabaseUrlSuccess = {
  ok: true;
  connectionString: string;
  envName: string;
  parsed: URL;
  meta: DatabaseUrlMeta;
  targetComparison?: TargetComparison | null;
};

export type ParsedDatabaseUrlFailure = {
  ok: false;
  code:
    | "DATABASE_ENV_VAR_MISSING"
    | "DATABASE_INVALID_URL"
    | "DATABASE_POOLER_INCOMPATIBLE"
    | "DATABASE_CONFIGURATION_ERROR";
  category: "configuration";
  envName: string;
  meta?: DatabaseUrlMeta;
  reason: string;
  diagnostics?: Record<string, unknown>;
  action: string;
};

export type ParsedDatabaseUrlResult = ParsedDatabaseUrlSuccess | ParsedDatabaseUrlFailure;

export type PreparedConnectionSsl = {
  connectionString: string;
  ssl: PoolConfig["ssl"] | undefined;
  effectiveSslMode: string;
};

export type DatabaseFailureClassification = {
  code: string;
  category: string;
  operation: string;
  referenceId: string;
  retryable: boolean;
  sqlState?: string;
  driverCode?: string;
  diagnostics: Record<string, unknown>;
  action: string;
};

export const PG_DNS_CODES: Set<string>;
export const PG_NETWORK_CODES: Set<string>;
export const PG_SSL_CODES: Set<string>;
export const PG_PROTOCOL_CODES: Set<string>;
export const PG_POOLER_INCOMPATIBLE_SQLSTATES: Set<string>;
export const PG_TIMEOUT_CODES: Set<string>;
export const PG_POOL_CODES: Set<string>;
export const PG_AUTHENTICATION_CODES: Set<string>;
export const PG_PERMISSION_CODES: Set<string>;
export const PG_CONFIGURATION_CODES: Set<string>;
export const PG_TABLE_MISSING_CODES: Set<string>;
export const PG_COLUMN_MISSING_CODES: Set<string>;
export const PG_SCHEMA_CODES: Set<string>;
export const PG_CONSTRAINT_CODES: Set<string>;

export function isSqlState(code: string): boolean;
export function isNeonHost(hostname: string): boolean;
export function isNeonPooledHost(hostname: string): boolean;
export function isLocalHost(hostname: string): boolean;
export function isPoolerEndpoint(parsedUrl: URL): boolean;
export function canonicalNeonHost(hostname: string): string;
export function getEffectiveSslMode(parsedUrl: URL): string | null;

export function parseDatabaseUrl(rawValue: string | undefined, envName?: string): ParsedDatabaseUrlResult;
export function comparePooledAndDirectTargets(runtimeParsed: URL, migrationParsed: URL): TargetComparison;
export function resolveRuntimeDatabaseUrl(env?: EnvLike): ParsedDatabaseUrlResult;
export function resolveMigrationDatabaseUrl(
  env?: EnvLike,
  options?: { requireUnpooled?: boolean }
): ParsedDatabaseUrlResult;
export function resolveVerificationDatabaseUrl(env?: EnvLike): ParsedDatabaseUrlResult;

export function prepareConnectionUrlAndSsl(
  connectionString: string,
  env?: EnvLike
): PreparedConnectionSsl;
export function resolveSslOnly(
  connectionString: string,
  env?: EnvLike
): PoolConfig["ssl"] | undefined;

export function buildMigrationClientConfig(
  connectionString: string,
  env?: EnvLike
): { clientConfig: ClientConfig; effectiveSslMode: string };
export function buildVerificationPoolConfig(
  connectionString: string,
  env?: EnvLike
): { poolConfig: PoolConfig; effectiveSslMode: string };

export function collectErrorCauseChain(error: unknown): unknown[];
export function extractErrorCodes(error: unknown): {
  sqlState?: string;
  driverCode?: string;
  primaryCode?: string;
};
export function extractCombinedErrorMessage(error: unknown): string;
export function isDrizzleErrorChain(error: unknown): boolean;
export function classifyDatabaseFailure(
  error: unknown,
  options?: {
    operation?: string;
    context?: "runtime" | "migration";
    referenceId?: string;
    meta?: DatabaseUrlMeta;
    effectiveSslMode?: string;
  }
): DatabaseFailureClassification;
