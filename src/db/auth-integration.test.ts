/**
 * Integration test: standard cookie-session authentication + Drizzle +
 * PostgreSQL schema, executed against PGlite (a real Postgres compiled to WASM)
 * with the repository's actual migrations applied.
 *
 * Covers: migrations -> signup -> verification email -> email verification ->
 * sign-in -> session retrieval -> sign-out, password reset + session revocation,
 * duplicate registration, Google OAuth user linking, optional unverified-signup
 * mode, plus queries against a database that was never migrated.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
import { users } from "./schema";

const emailCalls: Array<{ to: string; subject: string; url: string; action: string }> = [];

vi.mock("@/lib/email", () => ({
  sendAccountEmail: vi.fn(async (input: { to: string; subject: string; url: string; action: string }) => {
    emailCalls.push(input);
  })
}));

type MigratedDatabase = NodePgDatabase<typeof schema>;

async function createPglite() {
  return new PGlite();
}

async function applyMigrations(client: PGlite) {
  const dir = join(process.cwd(), "drizzle");
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    await client.exec(readFileSync(join(dir, file), "utf8"));
  }
}

async function createAuthFor(database: MigratedDatabase) {
  const { createSeoFlowAuth } = await import("@/auth");
  return createSeoFlowAuth(database);
}

const ENV_SNAPSHOT = { ...process.env };

beforeAll(() => {
  process.env.AUTH_SECRET = "integration-test-secret-integration-test-secret";
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
  delete process.env.REQUIRE_EMAIL_VERIFICATION;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
});

afterAll(() => {
  process.env = { ...ENV_SNAPSHOT };
});

describe("migrations produce a working authentication schema", () => {
  it("creates every table required by the auth layer", async () => {
    const client = await createPglite();
    try {
      await applyMigrations(client);
      const result = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'seoflow' AND table_name IN ('user','session','account','verification')
         ORDER BY table_name`
      );
      expect(result.rows.map((row) => row.table_name)).toEqual(["account", "session", "user", "verification"]);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("authentication flows against the migrated database", () => {
  let client: PGlite;
  let database: MigratedDatabase;
  let auth: Awaited<ReturnType<typeof createAuthFor>>;
  let activeSessionToken = "";

  beforeAll(async () => {
    client = await createPglite();
    await applyMigrations(client);
    database = drizzle(client, { schema }) as unknown as MigratedDatabase;
    auth = await createAuthFor(database);
  }, 90_000);

  afterAll(async () => {
    await client.close();
  });

  it("signs up a new user and sends a verification email", async () => {
    const response = await auth.signUpEmail({
      name: "Ada Lovelace",
      email: "ada@example.com",
      password: "correct horse battery staple"
    });
    expect(response.user?.email).toBe("ada@example.com");
    expect(response.requiresEmailVerification).toBe(true);
    expect(response.sessionToken).toBeNull();

    const verificationEmail = emailCalls.find((call) => call.action === "verify" && call.to === "ada@example.com");
    expect(verificationEmail).toBeTruthy();
    expect(verificationEmail!.url).toContain("/api/auth/verify-email?token=");
  });

  it("refuses sign-in before email verification", async () => {
    await expect(
      auth.signInEmail({ email: "ada@example.com", password: "correct horse battery staple" })
    ).rejects.toMatchObject({ code: "EMAIL_NOT_VERIFIED", status: 403 });
  });

  it("verifies the email address with the emailed token (single-use) and creates a session", async () => {
    const call = emailCalls.find((entry) => entry.action === "verify" && entry.to === "ada@example.com");
    const token = new URL(call!.url).searchParams.get("token")!;
    expect(token).toBeTruthy();

    const verified = await auth.verifyEmail({ token });
    expect(verified.status).toBe(true);
    expect(verified.user.emailVerified).toBe(true);
    expect(verified.sessionToken).toBeTruthy();

    // Token cannot be reused.
    await expect(auth.verifyEmail({ token })).rejects.toMatchObject({ code: "INVALID_OR_EXPIRED_TOKEN" });
  });

  it("signs in with verified credentials, validates session cookie, and signs out", async () => {
    const signedIn = await auth.signInEmail({
      email: "ada@example.com",
      password: "correct horse battery staple"
    });
    expect(signedIn.sessionToken).toBeTruthy();
    expect(signedIn.user.email).toBe("ada@example.com");
    activeSessionToken = signedIn.sessionToken;

    const cookieHeaders = new Headers({ cookie: `seoflow_session=${activeSessionToken}` });
    const session = await auth.getSession({ headers: cookieHeaders });
    expect(session?.user.email).toBe("ada@example.com");

    await auth.signOut({ headers: cookieHeaders });
    const afterSignOut = await auth.getSession({ headers: cookieHeaders });
    expect(afterSignOut).toBeNull();
  });

  it("rejects a wrong password with INVALID_EMAIL_OR_PASSWORD", async () => {
    await expect(
      auth.signInEmail({ email: "ada@example.com", password: "definitely-wrong-password" })
    ).rejects.toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD", status: 401 });
  });

  it("treats duplicate registration as an enumeration-safe no-op", async () => {
    const response = await auth.signUpEmail({
      name: "Ada Duplicate",
      email: "ada@example.com",
      password: "another password 123"
    });
    expect(response.sessionToken).toBeNull();
    expect(response.user).toBeNull();
    const rows = await database.select({ id: users.id }).from(users);
    expect(rows).toHaveLength(1);
  });

  it("resets the password through the emailed token, revokes old sessions, and signs in with the new password", async () => {
    const beforeReset = await auth.signInEmail({
      email: "ada@example.com",
      password: "correct horse battery staple"
    });

    await auth.requestPasswordReset({ email: "ada@example.com", redirectTo: "/reset-password" });
    const resetEmail = emailCalls.find((call) => call.action === "reset" && call.to === "ada@example.com");
    expect(resetEmail).toBeTruthy();
    const token = new URL(resetEmail!.url).searchParams.get("token")!;
    expect(token).toBeTruthy();

    const reset = await auth.resetPassword({ newPassword: "a brand new password 99", token });
    expect(reset.status).toBe(true);

    // Prior session was revoked by password reset.
    const oldSession = await auth.getSession({
      headers: new Headers({ cookie: `seoflow_session=${beforeReset.sessionToken}` })
    });
    expect(oldSession).toBeNull();

    // Old password rejected; new password accepted.
    await expect(
      auth.signInEmail({ email: "ada@example.com", password: "correct horse battery staple" })
    ).rejects.toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD" });

    const signedIn = await auth.signInEmail({
      email: "ada@example.com",
      password: "a brand new password 99"
    });
    expect(signedIn.sessionToken).toBeTruthy();
  });

  it("creates and links users through Google OAuth sign-in", async () => {
    const first = await auth.signInOrCreateGoogleUser({
      googleSub: "google-sub-123",
      email: "grace@example.com",
      name: "Grace Hopper",
      image: "https://example.com/grace.png"
    });
    expect(first.user.email).toBe("grace@example.com");
    expect(first.user.emailVerified).toBe(true);
    expect(first.sessionToken).toBeTruthy();

    const second = await auth.signInOrCreateGoogleUser({
      googleSub: "google-sub-123",
      email: "grace@example.com",
      name: "Grace Hopper"
    });
    expect(second.user.id).toBe(first.user.id);
  });

  it("supports immediate session creation when REQUIRE_EMAIL_VERIFICATION=false", async () => {
    process.env.REQUIRE_EMAIL_VERIFICATION = "false";
    try {
      const result = await auth.signUpEmail({
        name: "Linus Torvalds",
        email: "linus@example.com",
        password: "linux kernel password 99"
      });
      expect(result.requiresEmailVerification).toBe(false);
      expect(result.user?.emailVerified).toBe(true);
      expect(result.sessionToken).toBeTruthy();

      const session = await auth.getSession({
        headers: new Headers({ cookie: `seoflow_session=${result.sessionToken}` })
      });
      expect(session?.user.email).toBe("linus@example.com");
    } finally {
      delete process.env.REQUIRE_EMAIL_VERIFICATION;
    }
  });
});

describe("authentication against a database that was never migrated", () => {
  it("rejects signup instead of silently succeeding", async () => {
    const client = await createPglite();
    try {
      const database = drizzle(client, { schema }) as unknown as MigratedDatabase;
      const auth = await createAuthFor(database);
      await expect(
        auth.signUpEmail({
          name: "Grace Hopper",
          email: "grace@example.com",
          password: "password-12345"
        })
      ).rejects.toThrow();
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("auth configuration surface", () => {
  it("keeps Google OAuth disabled when credentials are absent and enables it when present", async () => {
    const client = await createPglite();
    try {
      const database = drizzle(client, { schema }) as unknown as MigratedDatabase;
      const auth = await createAuthFor(database);
      expect(auth.isGoogleEnabled()).toBe(false);

      process.env.GOOGLE_CLIENT_ID = "test-client-id";
      process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
      expect(auth.isGoogleEnabled()).toBe(true);
      delete process.env.GOOGLE_CLIENT_ID;
      delete process.env.GOOGLE_CLIENT_SECRET;
    } finally {
      await client.close();
    }
  }, 60_000);
});
