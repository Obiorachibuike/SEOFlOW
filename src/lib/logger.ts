/**
 * Structured JSON logging for SEOFlow.
 *
 * - Emits one JSON object per line (Vercel Runtime Logs parses these).
 * - Redacts credentials, tokens, cookies and connection strings before writing.
 * - Never throws: logging failures must not break authentication requests.
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";
export type LogFields = Record<string, unknown>;

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50
};

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|authorization|auth[-_]?header|cookie|set-cookie|api[-_]?key|access[-_]?key|client[-_]?secret|private[-_]?key|connection[-_]?string|database[-_]?url|pgpassword|pwd|credential|ciphertext|signature|session)/i;

const CONNECTION_STRING_PATTERN = /postgres(?:ql)?:\/\/[^\s"'`]+/gi;
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const BEARER_PATTERN = /bearer\s+[a-zA-Z0-9._~+/=-]+/gi;

function configuredLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL ?? "").trim().toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error" || raw === "fatal") {
    return raw;
  }
  return process.env.NODE_ENV === "production" ? "info" : "debug";
}

export function redactString(value: string): string {
  return value
    .replace(CONNECTION_STRING_PATTERN, "postgres://[redacted]")
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(EMAIL_PATTERN, "[redacted-email]");
}

function redactKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64);
}

const MAX_DEPTH = 4;
const MAX_ARRAY = 20;
const MAX_STRING = 500;

function sanitizeValue(key: string, value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return "[redacted]";
  }
  if (value === null || value === undefined) {
    return value ?? null;
  }
  const valueType = typeof value;
  if (valueType === "string") {
    const text = redactString(value as string);
    return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}…` : text;
  }
  if (valueType === "number" || valueType === "boolean") {
    return value;
  }
  if (valueType === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return sanitizeError(value);
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return "[array]";
    return value.slice(0, MAX_ARRAY).map((item) => sanitizeValue("item", item, depth + 1, seen));
  }
  if (valueType === "object") {
    if (seen.has(value as object)) return "[circular]";
    if (depth >= MAX_DEPTH) return "[object]";
    seen.add(value as object);
    const output: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      output[redactKey(childKey)] = sanitizeValue(childKey, childValue, depth + 1, seen);
    }
    return output;
  }
  return String(value);
}

export function sanitizeForLog(input: unknown): unknown {
  try {
    return sanitizeValue("root", input, 0, new WeakSet());
  } catch {
    return "[unserializable]";
  }
}

function errorChain(error: unknown): Error[] {
  const result: Error[] = [];
  const seen = new Set<object>();
  let current = error;
  while (current instanceof Error && !seen.has(current) && result.length < 8) {
    seen.add(current);
    result.push(current);
    current = (current as Error & { cause?: unknown }).cause;
  }
  return result;
}

function databaseErrorDetails(error: unknown): { code?: string; databaseError: boolean; source?: Error } {
  let recognizedSource: Error | undefined;
  for (const candidate of errorChain(error)) {
    const code = (candidate as Error & { code?: unknown }).code;
    const recognizedDriverCode = typeof code === "string" &&
      (/^[0-9A-Z]{5}$/.test(code) ||
        /^(ECONN|ETIMEDOUT|CONNECT_TIMEOUT|EHOST|ENET|ENOTFOUND|EAI_|EPIPE|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|57P03)/.test(code));
    const recognizedDatabaseError = /(?:DrizzleQueryError|DatabaseError|DatabaseConnectionConfigError)/i.test(candidate.name) ||
      /^failed query:/i.test(candidate.message);
    if (recognizedDriverCode && typeof code === "string") {
      return { code, databaseError: true, source: candidate };
    }
    if (recognizedDatabaseError && !recognizedSource) recognizedSource = candidate;
  }
  return recognizedSource
    ? { databaseError: true, source: recognizedSource }
    : { databaseError: false };
}

function sanitizeError(error: Error): Record<string, unknown> {
  const details = databaseErrorDetails(error);
  return {
    name: error.name,
    message: details.databaseError
      ? "Database operation failed"
      : typeof error.message === "string"
        ? redactString(error.message).slice(0, MAX_STRING)
        : "Unknown error",
    ...(details.code ? { code: details.code } : {})
  };
}

function write(level: LogLevel, event: string, fields: LogFields | undefined): void {
  try {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[configuredLevel()]) {
      return;
    }
    const entry: Record<string, unknown> = {
      severity: level.toUpperCase(),
      timestamp: new Date().toISOString(),
      service: "seoflow",
      event,
      environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
      ...(fields ? (sanitizeForLog(fields) as Record<string, unknown>) : {})
    };
    const line = JSON.stringify(entry);
    if (level === "error" || level === "fatal") {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  } catch {
    // Logging must never crash the application.
  }
}

export type Logger = {
  debug: (event: string, fields?: LogFields) => void;
  info: (event: string, fields?: LogFields) => void;
  warn: (event: string, fields?: LogFields) => void;
  error: (event: string, fields?: LogFields) => void;
  fatal: (event: string, fields?: LogFields) => void;
  child: (bindings: LogFields) => Logger;
};

export function createLogger(bindings: LogFields = {}): Logger {
  const make = (bound: LogFields): Logger => ({
    debug: (event, fields) => write("debug", event, { ...bound, ...fields }),
    info: (event, fields) => write("info", event, { ...bound, ...fields }),
    warn: (event, fields) => write("warn", event, { ...bound, ...fields }),
    error: (event, fields) => write("error", event, { ...bound, ...fields }),
    fatal: (event, fields) => write("fatal", event, { ...bound, ...fields }),
    child: (childBindings) => make({ ...bound, ...sanitizeForLog(childBindings) as LogFields })
  });
  return make(sanitizeForLog(bindings) as LogFields);
}

export const logger: Logger = createLogger();

const MAX_STACK = 4_000;

/**
 * Stack traces are written only to protected server logs and are never part of
 * an HTTP response. Disable with LOG_STACK_TRACES=false (e.g. where the log
 * sink is shared with third parties).
 */
function stackTracesEnabled(): boolean {
  return (process.env.LOG_STACK_TRACES ?? "true").trim().toLowerCase() !== "false";
}

/**
 * Extract safe structured diagnostics from an unknown thrown value. Database
 * errors retain SQLSTATE/driver codes and safe severity/routine metadata, but
 * deliberately omit raw messages and stacks because driver/ORM text may embed
 * SQL, row values or connection details. Non-database errors retain the
 * existing redacted server-side stack behavior.
 */
export function errorDiagnostics(error: unknown): LogFields {
  if (error instanceof Error) {
    const details = databaseErrorDetails(error);
    const diagnosticSource = details.source ?? error;
    const pgSeverity = (diagnosticSource as Error & { severity?: unknown }).severity;
    const pgRoutine = (diagnosticSource as Error & { routine?: unknown }).routine;
    const stack = !details.databaseError && stackTracesEnabled() && typeof error.stack === "string"
      ? redactString(error.stack)
      : undefined;
    return {
      errorName: error.name,
      errorMessage: details.databaseError
        ? "Database operation failed"
        : redactString(error.message).slice(0, MAX_STRING),
      ...(stack ? { errorStack: stack.slice(0, MAX_STACK) } : {}),
      ...(details.code ? { pgCode: details.code } : {}),
      ...(typeof pgSeverity === "string" ? { pgSeverity } : {}),
      ...(typeof pgRoutine === "string" ? { pgRoutine } : {})
    };
  }
  return { errorName: "UnknownError", errorMessage: redactString(String(error)).slice(0, MAX_STRING) };
}
