/**
 * Authentication operation-boundary tests.
 *
 * Real PostgreSQL semantics via PGlite with the repository's migrations, plus
 * fault injection, so each test proves *which* operation failed and *which*
 * error code was reported:
 *
 *  - missing `user` / `account` / `session` / `verification` tables
 *  - missing columns
 *  - connection refused
 *  - password hashing / verification failures
 *  - wrong password (must NOT be reported as a hashing failure)
 *  - session creation failure
 *  - missing / invalid AUTH_SECRET in production
 *  - email delivery failure
 *  - expired sessions, invalid verification tokens, password reset failures
 *  - Google OAuth user provisioning failure
 *
 * DDL used to simulate drift runs inside a transaction that is rolled back, so
 * every scenario sees the fully migrated schema.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@/db/schema";
import { AuthError, isAuthError } from "./errors";
import { classifyAuthError } from "@/lib/errors";

// Password routines are real by default; flags make them fail on demand.
const passwordFaults = vi.hoisted(() => ({ hash: false, verify: false }));

vi.mock("./password", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./password")>();
  return {
    ...actual,
    hashPassword: vi.fn(async (password: string) => {
      if (passwordFaults.hash) throw new Error("scrypt: memory limit exceeded");
      return actual.hashPassword(password);
    }),
    verifyPassword: vi.fn(async (password: string, hash: string) => {
      if (passwordFaults.verify) throw new Error("scrypt: internal failure");
      return actual.verifyPassword(password, hash);
    })
  };
});

const emailFaults = vi.hoisted(() => ({ fail: false }));

vi.mock("@/lib/email", () => ({
  sendAccountEmail: vi.fn(async () => {
    if (emailFaults.fail) throw new Error("SMTP connection refused");
  })
}));

import { createSeoFlowAuth, type SeoFlowDatabase } from "./index";

type PgliteDatabase = NodePgDatabase<typeof schema>;

async function migrate(client: PGlite) {
  const dir = join(process.cwd(), "drizzle");
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    await client.exec(readFileSync(join(dir, file), "utf8"));
  }
}

/** Wrap a database so specific drizzle calls fail with a chosen error. */
function faultyDatabase(
  base: PgliteDatabase,
  faults: {
    insertOn?: Record<string, Error>;
    selectFrom?: Record<string, Error>;
    connect?: Error;
  }
): SeoFlowDatabase {
  const tableName = (table: unknown): string => {
    const symbols = Object.getOwnPropertySymbols(table as object);
    for (const symbol of symbols) {
      if (symbol.description === "drizzle:Name") {
        return String((table as Record<symbol, unknown>)[symbol]);
      }
    }
    return "";
  };

  const guard = (error: Error | undefined) => {
    if (error) throw error;
  };

  return new Proxy(base as unknown as SeoFlowDatabase, {
    get(target, property, receiver) {
      if (faults.connect && (property === "select" || property === "insert" || property === "transaction")) {
        return () => {
          throw faults.connect;
        };
      }
      if (property === "insert") {
        return (table: unknown) => {
          guard(faults.insertOn?.[tableName(table)]);
          return (target as unknown as { insert: (t: unknown) => unknown }).insert(table);
        };
      }
      if (property === "select") {
        return (...args: unknown[]) => {
          const builder = (
            target as unknown as { select: (...a: unknown[]) => { from: (t: unknown) => unknown } }
          ).select(...args);
          const originalFrom = builder.from.bind(builder);
          return new Proxy(builder, {
            get(builderTarget, builderProperty) {
              if (builderProperty === "from") {
                return (table: unknown) => {
                  guard(faults.selectFrom?.[tableName(table)]);
                  return originalFrom(table);
                };
              }
              const value = (builderTarget as Record<string | symbol, unknown>)[builderProperty];
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(builderTarget) : value;
            }
          });
        };
      }
      const value = Reflect.get(target as object, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

const ENV = { ...process.env };

type ThrownError = {
  isAuthError: boolean;
  code: string;
  message: string;
  operation?: string;
  statusCode?: number;
  status?: number;
  referenceId?: string;
  action?: string;
};

async function expectFailure(
  promise: Promise<unknown>,
  expected: { code: string; operation?: string; statusCode?: number }
): Promise<ThrownError> {
  let caught: unknown;
  let resolved = false;
  try {
    await promise;
    resolved = true;
  } catch (error) {
    caught = error;
  }
  expect(resolved, `expected ${expected.code} but the operation resolved`).toBe(false);

  const authFailure = isAuthError(caught);
  const raw = caught as {
    code?: string;
    message?: string;
    operation?: string;
    statusCode?: number;
    status?: number;
    referenceId?: string;
    action?: string;
  };
  const normalized: ThrownError = {
    isAuthError: authFailure,
    code: String(raw.code),
    message: String(raw.message ?? ""),
    operation: raw.operation,
    statusCode: raw.statusCode,
    status: raw.status,
    referenceId: raw.referenceId,
    action: raw.action
  };

  expect(normalized.code).toBe(expected.code);
  if (expected.operation) expect(normalized.operation).toBe(expected.operation);
  if (expected.statusCode) expect(normalized.statusCode).toBe(expected.statusCode);
  return normalized;
}

/** A fully migrated, isolated database. */
async function freshAuth() {
  const client = new PGlite();
  await migrate(client);
  const database = drizzle(client, { schema }) as unknown as PgliteDatabase;
  return {
    client,
    database,
    auth: createSeoFlowAuth(database),
    close: () => client.close()
  };
}

describe("authentication operation boundaries (PGlite)", () => {
  let client: PGlite;
  let database: PgliteDatabase;
  let auth: ReturnType<typeof createSeoFlowAuth>;

  beforeAll(async () => {
    client = new PGlite();
    await migrate(client);
    database = drizzle(client, { schema }) as unknown as PgliteDatabase;
    auth = createSeoFlowAuth(database);
  }, 120_000);

  afterAll(async () => {
    process.env = { ...ENV };
    await client.close();
  });

  beforeEach(() => {
    passwordFaults.hash = false;
    passwordFaults.verify = false;
    emailFaults.fail = false;
    process.env.AUTH_SECRET = "operation-boundary-test-secret-32-chars";
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    (process.env as Record<string, string | undefined>).NODE_ENV = "test";
  });

  async function withDriftedAuth(ddl: string, run: (auth: ReturnType<typeof createSeoFlowAuth>) => Promise<void>) {
    const fresh = await freshAuth();
    try {
      await fresh.client.exec(ddl);
      await run(fresh.auth);
    } finally {
      await fresh.close();
    }
  }

  it("reports a missing user table as DATABASE_TABLE_MISSING on signup", async () => {
    await withDriftedAuth('DROP TABLE "seoflow"."user" CASCADE', async (driftedAuth) => {
      const error = await expectFailure(
        driftedAuth.signUpEmail({
          name: "Ada Lovelace",
          email: "missing-user@example.com",
          password: "correct horse battery"
        }),
        { code: "DATABASE_TABLE_MISSING", operation: "auth.signup.lookup", statusCode: 500 }
      );
      expect(error.message).toMatch(/table is missing/i);
      expect(error.message).not.toMatch(/relation|42P01|SQL/i);
      expect(error.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    });
  }, 60_000);

  it("reports a missing account table as DATABASE_TABLE_MISSING on signup", async () => {
    await withDriftedAuth('DROP TABLE "seoflow"."account" CASCADE', async (driftedAuth) => {
      await expectFailure(
        driftedAuth.signUpEmail({
          name: "Ada Lovelace",
          email: "missing-account@example.com",
          password: "correct horse battery"
        }),
        { code: "DATABASE_TABLE_MISSING", operation: "auth.signup.create-user" }
      );
    });
  }, 60_000);

  it("reports a missing verification table as DATABASE_TABLE_MISSING when issuing the token", async () => {
    await withDriftedAuth('DROP TABLE "seoflow"."verification" CASCADE', async (driftedAuth) => {
      await expectFailure(
        driftedAuth.signUpEmail({
          name: "Ada Lovelace",
          email: "missing-verification@example.com",
          password: "correct horse battery"
        }),
        { code: "DATABASE_TABLE_MISSING", operation: "auth.verification-token.verify" }
      );
    });
  }, 60_000);

  it("reports a missing session table as DATABASE_TABLE_MISSING when creating the session", async () => {
    const fresh = await freshAuth();
    try {
      const signedUp = await fresh.auth.signUpEmail({
        name: "Session Drift",
        email: "session-drift@example.com",
        password: "correct horse battery"
      });
      expect(signedUp.user).toBeTruthy();
      await fresh.client.query('UPDATE "seoflow"."user" SET email_verified = true WHERE email = $1', [
        "session-drift@example.com"
      ]);
      await fresh.client.exec('DROP TABLE "seoflow"."session" CASCADE');

      const error = await expectFailure(
        fresh.auth.signInEmail({ email: "session-drift@example.com", password: "correct horse battery" }),
        { code: "DATABASE_TABLE_MISSING", operation: "auth.session.create" }
      );
      expect(error.message).toMatch(/table is missing/i);
    } finally {
      await fresh.close();
    }
  }, 60_000);

  it("reports a missing session table when reading a session", async () => {
    await withDriftedAuth('DROP TABLE "seoflow"."session" CASCADE', async (driftedAuth) => {
      await expectFailure(driftedAuth.getSession({ headers: new Headers({ cookie: "seoflow_session=abc" }) }), {
        code: "DATABASE_TABLE_MISSING",
        operation: "auth.session.lookup"
      });
    });
  }, 60_000);

  it("reports a missing column as DATABASE_COLUMN_MISSING", async () => {
    await withDriftedAuth('ALTER TABLE "seoflow"."user" DROP COLUMN "email_verified"', async (driftedAuth) => {
      await expectFailure(
        driftedAuth.signInEmail({ email: "column@example.com", password: "correct horse battery" }),
        { code: "DATABASE_COLUMN_MISSING", operation: "auth.signin.lookup" }
      );
    });
  }, 60_000);

  it("reports a refused connection as DATABASE_CONNECTION_ERROR without falling back to a generic message", async () => {
    const broken = faultyDatabase(database, {
      connect: Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "ECONNREFUSED" })
    });
    const brokenAuth = createSeoFlowAuth(broken);
    const error = await expectFailure(
      brokenAuth.signInEmail({ email: "ada@example.com", password: "correct horse battery" }),
      { code: "DATABASE_CONNECTION_ERROR", operation: "auth.signin.lookup", statusCode: 503 }
    );
    expect(error.message).toMatch(/cannot connect to its database/i);
    expect(error.message).not.toMatch(/10\.0\.0\.5|ECONNREFUSED/);
  });

  it("reports password hashing failures as AUTH_PASSWORD_HASH_ERROR during signup", async () => {
    passwordFaults.hash = true;
    const error = await expectFailure(
      auth.signUpEmail({ name: "Hash Fail", email: "hashfail@example.com", password: "correct horse battery" }),
      { code: "AUTH_PASSWORD_HASH_ERROR", operation: "auth.signup.password-hash" }
    );
    expect(error.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(error.message).toMatch(/could not securely process your password/i);
  });

  it("reports password verification failures as AUTH_PASSWORD_VERIFY_ERROR", async () => {
    await auth.signUpEmail({ name: "Verify Fail", email: "verifyfail@example.com", password: "correct horse battery" });
    await client.query('UPDATE "seoflow"."user" SET email_verified = true WHERE email = $1', ["verifyfail@example.com"]);
    passwordFaults.verify = true;
    const error = await expectFailure(
      auth.signInEmail({ email: "verifyfail@example.com", password: "correct horse battery" }),
      { code: "AUTH_PASSWORD_VERIFY_ERROR", operation: "auth.signin.password-verify" }
    );
    expect(error.message).toMatch(/could not verify your credentials/i);
  });

  it("treats a wrong password as invalid credentials, never as a hashing failure", async () => {
    await auth.signUpEmail({ name: "Wrong Pass", email: "wrongpass@example.com", password: "correct horse battery" });
    await client.query('UPDATE "seoflow"."user" SET email_verified = true WHERE email = $1', ["wrongpass@example.com"]);
    const error = await expectFailure(
      auth.signInEmail({ email: "wrongpass@example.com", password: "not-the-password" }),
      { code: "INVALID_EMAIL_OR_PASSWORD" }
    );
    expect(error.status).toBe(401);
  });

  it("reports a session insertion failure as AUTH_SESSION_CREATE_ERROR after credentials succeed", async () => {
    await auth.signUpEmail({ name: "Session Fail", email: "sessionfail@example.com", password: "correct horse battery" });
    await client.query('UPDATE "seoflow"."user" SET email_verified = true WHERE email = $1', ["sessionfail@example.com"]);
    const broken = faultyDatabase(database, { insertOn: { session: new Error("pool closed unexpectedly") } });
    const error = await expectFailure(
      createSeoFlowAuth(broken).signInEmail({ email: "sessionfail@example.com", password: "correct horse battery" }),
      { code: "AUTH_SESSION_CREATE_ERROR", operation: "auth.session.create", statusCode: 503 }
    );
    expect(error.message).toMatch(/could not create your login session/i);
    expect(error.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reports a missing AUTH_SECRET in production as AUTH_SECRET_MISSING", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    delete process.env.AUTH_SECRET;
    delete process.env.SESSION_SECRET;
    const error = await expectFailure(
      auth.signUpEmail({ name: "No Secret", email: "nosecret@example.com", password: "correct horse battery" }),
      { code: "AUTH_SECRET_MISSING" }
    );
    expect(error.statusCode).toBe(500);
    expect(error.message).toMatch(/signing key is missing/i);
    expect(JSON.stringify(error)).not.toMatch(/local-development-secret/);
  });

  it("reports a too-short AUTH_SECRET in production as AUTH_SECRET_INVALID", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.AUTH_SECRET = "short";
    const error = await expectFailure(
      auth.signUpEmail({ name: "Short Secret", email: "shortsecret@example.com", password: "correct horse battery" }),
      { code: "AUTH_SECRET_INVALID" }
    );
    expect(JSON.stringify(error)).not.toContain("short");
  });

  it("reports email delivery failures as EMAIL_DELIVERY_ERROR without leaking SMTP details", async () => {
    emailFaults.fail = true;
    const error = await expectFailure(
      auth.signUpEmail({ name: "Mail Fail", email: "mailfail@example.com", password: "correct horse battery" }),
      { code: "EMAIL_DELIVERY_ERROR", operation: "auth.verification-email" }
    );
    expect(error.message).toMatch(/could not send the requested email/i);
    expect(error.message).not.toMatch(/SMTP connection refused/);
    // The unverified user is cleaned up so the visitor can retry.
    const rows = await client.query('SELECT id FROM "seoflow"."user" WHERE email = $1', ["mailfail@example.com"]);
    expect(rows.rows).toHaveLength(0);
  });

  it("returns null for an expired session and does not throw", async () => {
    const signedUp = await auth.signUpEmail({
      name: "Expired Session",
      email: "expired@example.com",
      password: "correct horse battery"
    });
    expect(signedUp.user).toBeTruthy();
    const token = await auth.signInEmail({ email: "expired@example.com", password: "correct horse battery" }).then(
      (result) => result.sessionToken,
      () => null
    );
    expect(token).toBeNull(); // verification still required: expected 403
    await client.query('UPDATE "seoflow"."user" SET email_verified = true WHERE email = $1', ["expired@example.com"]);
    const signedIn = await auth.signInEmail({ email: "expired@example.com", password: "correct horse battery" });
    await client.query('UPDATE "seoflow"."session" SET expires_at = now() - interval \'1 hour\' WHERE token IS NOT NULL');
    const session = await auth.getSession({
      headers: new Headers({ cookie: `seoflow_session=${signedIn.sessionToken}` })
    });
    expect(session).toBeNull();
  });

  it("rejects an invalid verification token with INVALID_OR_EXPIRED_TOKEN", async () => {
    const error = await expectFailure(auth.verifyEmail({ token: "a".repeat(43) }), {
      code: "INVALID_OR_EXPIRED_TOKEN"
    });
    expect(error.status).toBe(400);
  });

  it("reports a password-reset lookup failure as DATABASE_TABLE_MISSING", async () => {
    await withDriftedAuth('DROP TABLE "seoflow"."verification" CASCADE', async (driftedAuth) => {
      await expectFailure(driftedAuth.resetPassword({ token: "a".repeat(43), newPassword: "brand new password 9" }), {
        code: "DATABASE_TABLE_MISSING",
        operation: "auth.reset-password.lookup"
      });
    });
  }, 60_000);

  it("reports Google user provisioning failures without exposing SQL", async () => {
    await withDriftedAuth('DROP TABLE "seoflow"."account" CASCADE', async (driftedAuth) => {
      const error = await expectFailure(
        driftedAuth.signInOrCreateGoogleUser({ googleSub: "g-1", email: "google@example.com", name: "Grace" }),
        { code: "DATABASE_TABLE_MISSING", operation: "auth.oauth.google.user" }
      );
      expect(error.message).not.toMatch(/inner join|select|relation/i);
    });
  }, 60_000);

  it("classifies a real PostgreSQL unique-constraint violation as DATABASE_CONSTRAINT_ERROR", async () => {
    const fresh = await freshAuth();
    try {
      await fresh.client.query(
        `INSERT INTO "seoflow"."user" (id, name, email, created_at, updated_at) VALUES ($1, $2, $3, now(), now())`,
        ["user-1", "Ada", "duplicate@example.com"]
      );
      let pgError: unknown;
      try {
        await fresh.client.query(
          `INSERT INTO "seoflow"."user" (id, name, email, created_at, updated_at) VALUES ($1, $2, $3, now(), now())`,
          ["user-2", "Ada Again", "duplicate@example.com"]
        );
      } catch (error) {
        pgError = error;
      }
      const classified = classifyAuthError(pgError, "auth.signup.create-user");
      expect(classified.code).toBe("DATABASE_CONSTRAINT_ERROR");
      expect(classified.statusCode).toBe(409);
      expect(classified.retryable).toBe(false);
      expect(classified.message).not.toMatch(/duplicate key|constraint|user_email/i);
    } finally {
      await fresh.close();
    }
  }, 60_000);
});

describe("unexpected failures keep a safe fallback", () => {
  it("classifies a non-database exception raised inside an operation with the operation's code", async () => {
    const client = new PGlite();
    const database = drizzle(client, { schema }) as unknown as PgliteDatabase;
    await migrate(client);
    const auth = createSeoFlowAuth(
      faultyDatabase(database, { selectFrom: { user: Object.assign(new Error("unexpected internal failure"), { name: "TypeError" }) } })
    );
    // Operation boundaries name the failing step (signup) rather than collapsing
    // into a generic code, and never echo the raw exception message.
    const error = await expectFailure(
      auth.signUpEmail({ name: "Boom", email: "boom@example.com", password: "correct horse battery" }),
      { code: "AUTH_SIGNUP_FAILED", operation: "auth.signup.lookup" }
    );
    expect(error.message).toMatch(/couldn't create your account/i);
    expect(error.message).not.toMatch(/unexpected internal failure/i);
    expect(error.referenceId).toMatch(/^[0-9a-f-]{36}$/);
    await client.close();
  }, 120_000);

  it("keeps AuthError semantics for expected client outcomes", () => {
    const error = new AuthError(401, "INVALID_EMAIL_OR_PASSWORD", "Invalid email or password.");
    expect(isAuthError(error)).toBe(true);
    expect(error.status).toBe(401);
  });
});
