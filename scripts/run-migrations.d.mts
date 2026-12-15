import type { DatabaseUrlMeta, EnvLike } from "../src/db/connection-utils.mjs";

export const TARGET_SCHEMA: "seoflow";

export interface MigrationManifestEntry {
  tag: string;
  createdAt: number;
  hash: string;
  statements: string[];
}

export type ResolvedMigrationConnection =
  | {
      ok: true;
      connectionString: string;
      envName: string;
      source: "unpooled" | "primary";
      meta: DatabaseUrlMeta;
    }
  | {
      ok: false;
      code:
        | "DATABASE_ENV_VAR_MISSING"
        | "DATABASE_INVALID_URL"
        | "DATABASE_POOLER_INCOMPATIBLE"
        | "DATABASE_CONFIGURATION_ERROR";
      category: "configuration";
      envName: string;
      reason: string;
      meta?: DatabaseUrlMeta;
      diagnostics?: Record<string, unknown>;
      action: string;
    };

export interface MigrationVerificationSuccess {
  database: string;
  schema: string;
  searchPath: string;
  migrationCount: number;
}

export interface SqlQueryClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export function resolveMigrationConnectionString(
  env?: EnvLike,
  options?: { requireUnpooled?: boolean }
): ResolvedMigrationConnection;

export function migrationManifest(drizzleDir?: string): MigrationManifestEntry[];

export function applyMigrationsWithVerification(
  client: SqlQueryClient,
  manifest?: MigrationManifestEntry[]
): Promise<MigrationVerificationSuccess>;
