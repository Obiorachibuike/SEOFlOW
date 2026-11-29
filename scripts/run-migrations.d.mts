export const TARGET_SCHEMA: "seoflow";

export interface MigrationManifestEntry {
  tag: string;
  createdAt: number;
  hash: string;
  statements: string[];
}

export type ResolvedMigrationConnection =
  | { ok: true; connectionString: string; source: "unpooled" | "primary" }
  | { ok: false; action: string };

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
  env?: Partial<NodeJS.ProcessEnv>
): ResolvedMigrationConnection;

export function migrationManifest(drizzleDir?: string): MigrationManifestEntry[];

export function applyMigrationsWithVerification(
  client: SqlQueryClient,
  manifest?: MigrationManifestEntry[]
): Promise<MigrationVerificationSuccess>;
