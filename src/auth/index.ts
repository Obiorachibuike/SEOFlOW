import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { db } from "@/db";
import * as schema from "@/db/schema";
import { accounts, sessions, users, verifications } from "@/db/schema";
import { sendAccountEmail } from "@/lib/email";
import { logger, errorDiagnostics } from "@/lib/logger";
import {
  AppError,
  ERROR_CODES,
  PUBLIC_MESSAGES,
  classifyAuthError,
  isAppError,
  type ErrorCode
} from "@/lib/errors";
import { AuthError } from "./errors";
import { hashPassword, verifyDummyPassword, verifyPassword } from "./password";
import {
  EMAIL_VERIFY_TTL_MS,
  PASSWORD_RESET_TTL_MS,
  SESSION_COOKIE_NAME,
  SESSION_REFRESH_THRESHOLD_MS,
  SESSION_TTL_MS,
  isEmailVerificationRequired,
  parseCookie,
  resolveAppUrl,
  resolveAuthSecret,
  sanitizeCallbackUrl
} from "./config";

export {
  AuthError,
  isAuthError
} from "./errors";

export {
  GOOGLE_OAUTH_STATE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  buildClearSessionCookie,
  buildSessionCookie,
  isEmailVerificationRequired,
  parseCookie,
  resolveAppUrl,
  resolveAuthSecret,
  resolveTrustedOrigins,
  safeEqualStrings,
  sanitizeCallbackUrl,
  signPayload,
  verifySignedPayload
} from "./config";

export type SeoFlowDatabase = NodePgDatabase<typeof schema>;

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  platformRole: "user" | "super_admin";
  createdAt: Date;
  updatedAt: Date;
};

export type AuthSession = {
  id: string;
  userId: string;
  expiresAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SessionData = {
  user: AuthUser;
  session: AuthSession;
};

const signUpSchema = z.object({
  name: z.string().trim().min(2, "Your name must contain at least 2 characters.").max(100, "Your name must be 100 characters or fewer."),
  email: z.string().trim().email("Please enter a valid email address.").max(320),
  password: z.string().min(8, "Your password must contain at least 8 characters.").max(128, "Your password must be 128 characters or fewer."),
  callbackURL: z.string().optional()
});

const signInSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address.").max(320),
  password: z.string().min(1, "Please enter your password.").max(128)
});

const emailOnlySchema = z.object({
  email: z.string().trim().email("Please enter a valid email address.").max(320),
  redirectTo: z.string().optional(),
  callbackURL: z.string().optional()
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(16, "This password reset link is invalid or has expired.").max(256),
  newPassword: z.string().min(8, "Your password must contain at least 8 characters.").max(128, "Your password must be 128 characters or fewer.")
});

function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

function hashToken(rawToken: string): string {
  return createHmac("sha256", resolveAuthSecret()).update(rawToken).digest("hex");
}

function toAuthUser(row: typeof users.$inferSelect): AuthUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerified,
    image: row.image,
    platformRole: row.platformRole,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function toAuthSession(row: typeof sessions.$inferSelect): AuthSession {
  return {
    id: row.id,
    userId: row.userId,
    expiresAt: row.expiresAt,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

/**
 * Operation boundary: run one authentication step and, if it fails, surface an
 * error whose code names the step that failed while preserving the specific
 * classification (missing table, database down, missing secret, …) and the
 * reference ID assigned when the failure was first observed.
 *
 * `errorCode` overrides only when the subclass is an unrelated generic
 * fallback; evidence-backed codes always win.
 */
async function runAuthOperation<T>(
  operation: string,
  errorCode: ErrorCode,
  run: () => Promise<T>,
  options: { stage?: string } = {}
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AuthError) throw error;
    const classified = classifyAuthError(error, operation, errorCode);
    if (!options.stage) throw classified;
    throw new AppError(classified.code, classified.message, {
      operation,
      cause: error,
      referenceId: classified.referenceId,
      category: classified.category,
      statusCode: classified.statusCode,
      retryable: classified.retryable,
      severity: classified.severity,
      action: classified.action,
      details: { ...classified.details, stage: options.stage }
    });
  }
}

/** Hash a password, reporting hashing failures as AUTH_PASSWORD_HASH_ERROR. */
async function hashPasswordSafely(password: string, operation: string): Promise<string> {
  try {
    return await hashPassword(password);
  } catch (error) {
    throw new AppError(ERROR_CODES.AUTH_PASSWORD_HASH_ERROR, PUBLIC_MESSAGES.AUTH_PASSWORD_HASH_ERROR, {
      operation,
      cause: error,
      retryable: true,
      details: { stage: "password_hashing" }
    });
  }
}

/**
 * Verify a password against its stored hash. A mismatch is a *credential*
 * outcome (returns false); only a genuine failure of the hashing routine
 * (e.g. the scrypt call erroring) is reported as AUTH_PASSWORD_VERIFY_ERROR.
 */
async function verifyPasswordSafely(password: string, storedHash: string, operation: string): Promise<boolean> {
  try {
    return await verifyPassword(password, storedHash);
  } catch (error) {
    throw new AppError(ERROR_CODES.AUTH_PASSWORD_VERIFY_ERROR, PUBLIC_MESSAGES.AUTH_PASSWORD_VERIFY_ERROR, {
      operation,
      cause: error,
      retryable: true,
      details: { stage: "password_verification" }
    });
  }
}

/** Burn equivalent time for unknown accounts; a failure here must not block the generic 401. */
async function verifyDummyPasswordSafely(password: string, operation: string): Promise<void> {
  try {
    await verifyDummyPassword(password);
  } catch (error) {
    logger.error("AUTH_DUMMY_PASSWORD_VERIFY_FAILED", {
      operation,
      ...errorDiagnostics(error)
    });
  }
}

async function sendAccountEmailSafely(
  input: { to: string; subject: string; url: string; action: "verify" | "reset" | "invite" },
  operation: string
): Promise<void> {
  try {
    await sendAccountEmail(input);
  } catch (error) {
    const causeAppError = isAppError(error) ? error : undefined;
    const appError = new AppError(ERROR_CODES.EMAIL_DELIVERY_ERROR, PUBLIC_MESSAGES.EMAIL_DELIVERY_ERROR, {
      operation,
      cause: error,
      retryable: true,
      referenceId: causeAppError?.referenceId
    });
    logger.error("AUTH_EMAIL_DELIVERY_FAILED", {
      operation,
      code: appError.code,
      referenceId: appError.referenceId,
      action: input.action,
      ...errorDiagnostics(error)
    });
    throw appError;
  }
}

/** Factory used by the application singleton and by integration tests. */
export function createSeoFlowAuth(database: SeoFlowDatabase) {
  async function createSessionForUser(
    userId: string,
    meta?: { ipAddress?: string | null; userAgent?: string | null }
  ): Promise<{ session: AuthSession; sessionToken: string }> {
    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

    const inserted = await runAuthOperation(
      "auth.session.create",
      ERROR_CODES.AUTH_SESSION_CREATE_ERROR,
      () =>
        database
          .insert(sessions)
          .values({
            id: randomUUID(),
            token: tokenHash,
            userId,
            expiresAt,
            ipAddress: meta?.ipAddress ?? null,
            userAgent: meta?.userAgent ?? null,
            createdAt: now,
            updatedAt: now
          })
          .returning(),
      { stage: "session_insert" }
    );
    const [created] = inserted;

    if (!created) {
      throw new AppError(ERROR_CODES.AUTH_SESSION_CREATE_ERROR, PUBLIC_MESSAGES.AUTH_SESSION_CREATE_ERROR, {
        operation: "auth.session.create",
        details: { stage: "session_insert", reason: "no row returned" }
      });
    }

    return { session: toAuthSession(created), sessionToken: rawToken };
  }

  async function issueVerificationToken(userId: string, prefix: "verify" | "reset", ttlMs: number): Promise<string> {
    const identifier = `${prefix}:${userId}`;
    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    await runAuthOperation(`auth.verification-token.${prefix}`, ERROR_CODES.AUTH_VERIFICATION_ERROR, async () => {
      await database.transaction(async (tx) => {
        await tx.delete(verifications).where(eq(verifications.identifier, identifier));
        await tx.insert(verifications).values({
          id: randomUUID(),
          identifier,
          value: tokenHash,
          expiresAt,
          createdAt: now,
          updatedAt: now
        });
      });
    });

    return rawToken;
  }

  return {
    isGoogleEnabled(): boolean {
      return Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
    },

    async getSession(input: { headers: Headers }): Promise<SessionData | null> {
      const rawToken = parseCookie(input.headers.get("cookie"), SESSION_COOKIE_NAME);
      if (!rawToken) return null;

      const tokenHash = hashToken(rawToken);
      const [row] = await runAuthOperation(
        "auth.session.lookup",
        ERROR_CODES.AUTH_SESSION_LOOKUP_ERROR,
        () =>
          database
            .select({ session: sessions, user: users })
            .from(sessions)
            .innerJoin(users, eq(users.id, sessions.userId))
            .where(eq(sessions.token, tokenHash))
            .limit(1),
        { stage: "session_select" }
      );

      if (!row) return null;

      const now = new Date();
      if (row.session.expiresAt <= now) {
        await database.delete(sessions).where(eq(sessions.id, row.session.id)).catch(() => undefined);
        return null;
      }

      const remainingMs = row.session.expiresAt.getTime() - now.getTime();
      let activeSession = row.session;
      if (remainingMs < SESSION_REFRESH_THRESHOLD_MS) {
        const nextExpiry = new Date(now.getTime() + SESSION_TTL_MS);
        const [updated] = await database
          .update(sessions)
          .set({ expiresAt: nextExpiry, updatedAt: now })
          .where(eq(sessions.id, row.session.id))
          .returning()
          .catch(() => [row.session]);
        if (updated) activeSession = updated;
      }

      return {
        user: toAuthUser(row.user),
        session: toAuthSession(activeSession)
      };
    },

    async signUpEmail(input: {
      name: string;
      email: string;
      password: string;
      callbackURL?: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    }): Promise<{
      user: { id: string; name: string; email: string; emailVerified: boolean } | null;
      requiresEmailVerification: boolean;
      sessionToken: string | null;
    }> {
      const parsed = signUpSchema.safeParse(input);
      if (!parsed.success) {
        throw new AuthError(400, "VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "Please check your registration details.");
      }

      const name = parsed.data.name;
      const email = parsed.data.email.toLowerCase();
      const password = parsed.data.password;
      const requireVerification = isEmailVerificationRequired();

      const [existing] = await runAuthOperation(
        "auth.signup.lookup",
        ERROR_CODES.AUTH_SIGNUP_FAILED,
        () => database.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1),
        { stage: "user_lookup" }
      );

      if (existing) {
        // Equalize timing and avoid leaking whether an email is already registered.
        await verifyDummyPasswordSafely(password, "auth.signup.duplicate");
        return { user: null, requiresEmailVerification: requireVerification, sessionToken: null };
      }

      const passwordHash = await hashPasswordSafely(password, "auth.signup.password-hash");
      const userId = randomUUID();
      const now = new Date();

      const createdUser = await runAuthOperation(
        "auth.signup.create-user",
        ERROR_CODES.AUTH_SIGNUP_FAILED,
        () =>
          database.transaction(async (tx) => {
            const [insertedUser] = await tx
              .insert(users)
              .values({
                id: userId,
                name,
                email,
                emailVerified: !requireVerification,
                createdAt: now,
                updatedAt: now
              })
              .returning();

            await tx.insert(accounts).values({
              id: randomUUID(),
              accountId: userId,
              providerId: "credential",
              userId,
              password: passwordHash,
              createdAt: now,
              updatedAt: now
            });

            return insertedUser;
          }),
        { stage: "user_and_credential_insert" }
      );

      if (requireVerification) {
        const rawToken = await issueVerificationToken(userId, "verify", EMAIL_VERIFY_TTL_MS);
        const appUrl = resolveAppUrl();
        const safeCallback = sanitizeCallbackUrl(parsed.data.callbackURL, "/dashboard");
        const verifyUrl = `${appUrl}/api/auth/verify-email?token=${encodeURIComponent(rawToken)}&callbackURL=${encodeURIComponent(safeCallback)}`;

        try {
          await sendAccountEmailSafely(
            { to: email, subject: "Verify your SEOFlow email", url: verifyUrl, action: "verify" },
            "auth.verification-email"
          );
        } catch (error) {
          // Clean up unverified user so the visitor can retry once mail delivery recovers.
          await database.delete(verifications).where(eq(verifications.identifier, `verify:${userId}`)).catch(() => undefined);
          await database.delete(users).where(eq(users.id, userId)).catch(() => undefined);
          throw error;
        }

        return {
          user: {
            id: createdUser.id,
            name: createdUser.name,
            email: createdUser.email,
            emailVerified: createdUser.emailVerified
          },
          requiresEmailVerification: true,
          sessionToken: null
        };
      }

      const { sessionToken } = await createSessionForUser(userId, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent
      });

      return {
        user: {
          id: createdUser.id,
          name: createdUser.name,
          email: createdUser.email,
          emailVerified: createdUser.emailVerified
        },
        requiresEmailVerification: false,
        sessionToken
      };
    },

    async verifyEmail(input: {
      token: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    }): Promise<{ status: true; user: AuthUser; session: AuthSession; sessionToken: string }> {
      const token = input.token?.trim();
      if (!token || token.length < 16 || token.length > 256) {
        throw new AuthError(400, "INVALID_OR_EXPIRED_TOKEN", "This verification link is invalid or has expired.");
      }

      const tokenHash = hashToken(token);
      const [record] = await runAuthOperation(
        "auth.verify-email.lookup",
        ERROR_CODES.AUTH_VERIFICATION_ERROR,
        () => database.select().from(verifications).where(eq(verifications.value, tokenHash)).limit(1),
        { stage: "verification_token_lookup" }
      );

      if (!record || !record.identifier.startsWith("verify:") || record.expiresAt <= new Date()) {
        if (record) {
          await database.delete(verifications).where(eq(verifications.id, record.id)).catch(() => undefined);
        }
        throw new AuthError(400, "INVALID_OR_EXPIRED_TOKEN", "This verification link is invalid or has expired.");
      }

      const userId = record.identifier.slice("verify:".length);
      const now = new Date();

      const updatedUser = await runAuthOperation(
        "auth.verify-email.confirm",
        ERROR_CODES.AUTH_VERIFICATION_ERROR,
        () =>
          database.transaction(async (tx) => {
            const [user] = await tx
              .update(users)
              .set({ emailVerified: true, updatedAt: now })
              .where(eq(users.id, userId))
              .returning();

            await tx.delete(verifications).where(eq(verifications.identifier, record.identifier));
            return user;
          }),
        { stage: "user_verify_update" }
      );

      if (!updatedUser) {
        throw new AuthError(400, "INVALID_OR_EXPIRED_TOKEN", "This verification link is invalid or has expired.");
      }

      const { session, sessionToken } = await createSessionForUser(updatedUser.id, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent
      });

      return { status: true, user: toAuthUser(updatedUser), session, sessionToken };
    },

    async resendVerificationEmail(input: { email: string; callbackURL?: string }): Promise<{ status: true }> {
      const parsed = emailOnlySchema.safeParse(input);
      if (!parsed.success) {
        throw new AuthError(400, "VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "Please enter a valid email address.");
      }

      const email = parsed.data.email.toLowerCase();
      const [user] = await runAuthOperation(
        "auth.resend-verification.lookup",
        ERROR_CODES.AUTH_VERIFICATION_ERROR,
        () => database.select().from(users).where(eq(users.email, email)).limit(1),
        { stage: "user_lookup" }
      );
      if (!user || user.emailVerified) {
        return { status: true };
      }

      const rawToken = await issueVerificationToken(user.id, "verify", EMAIL_VERIFY_TTL_MS);
      const appUrl = resolveAppUrl();
      const safeCallback = sanitizeCallbackUrl(parsed.data.callbackURL, "/dashboard");
      const verifyUrl = `${appUrl}/api/auth/verify-email?token=${encodeURIComponent(rawToken)}&callbackURL=${encodeURIComponent(safeCallback)}`;

      await sendAccountEmailSafely(
        { to: user.email, subject: "Verify your SEOFlow email", url: verifyUrl, action: "verify" },
        "auth.verification-email"
      );

      return { status: true };
    },

    async signInEmail(input: {
      email: string;
      password: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    }): Promise<{ user: AuthUser; session: AuthSession; sessionToken: string }> {
      const parsed = signInSchema.safeParse(input);
      if (!parsed.success) {
        throw new AuthError(400, "VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "Please enter your email and password.");
      }

      const email = parsed.data.email.toLowerCase();
      const password = parsed.data.password;

      const [row] = await runAuthOperation(
        "auth.signin.lookup",
        ERROR_CODES.AUTH_LOGIN_FAILED,
        () =>
          database
            .select({ user: users, account: accounts })
            .from(users)
            .leftJoin(accounts, and(eq(accounts.userId, users.id), eq(accounts.providerId, "credential")))
            .where(eq(users.email, email))
            .limit(1),
        { stage: "user_and_credential_lookup" }
      );

      if (!row || !row.account?.password) {
        // No such user (or no password credential). Burn comparable time so the
        // response cannot be used to enumerate accounts.
        await verifyDummyPasswordSafely(password, "auth.signin.unknown-user");
        throw new AuthError(
          401,
          "INVALID_EMAIL_OR_PASSWORD",
          "Invalid email or password.",
          { category: "authentication" }
        );
      }

      const valid = await verifyPasswordSafely(password, row.account.password, "auth.signin.password-verify");
      if (!valid) {
        // A wrong password is a credential outcome — never a "hashing system" failure.
        throw new AuthError(401, "INVALID_EMAIL_OR_PASSWORD", "Invalid email or password.");
      }

      if (isEmailVerificationRequired() && !row.user.emailVerified) {
        throw new AuthError(
          403,
          "EMAIL_NOT_VERIFIED",
          "Please verify your email address before signing in. Check your inbox for the verification link."
        );
      }

      const { session, sessionToken } = await createSessionForUser(row.user.id, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent
      });

      return {
        user: toAuthUser(row.user),
        session,
        sessionToken
      };
    },

    async signOut(input: { headers: Headers }): Promise<{ status: true }> {
      const rawToken = parseCookie(input.headers.get("cookie"), SESSION_COOKIE_NAME);
      if (rawToken) {
        const tokenHash = hashToken(rawToken);
        await runAuthOperation(
          "auth.signout",
          ERROR_CODES.AUTH_SESSION_ERROR,
          () => database.delete(sessions).where(eq(sessions.token, tokenHash)),
          { stage: "session_delete" }
        );
      }
      return { status: true };
    },

    async requestPasswordReset(input: { email: string; redirectTo?: string }): Promise<{ status: true }> {
      const parsed = emailOnlySchema.safeParse(input);
      if (!parsed.success) {
        throw new AuthError(400, "VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "Please enter a valid email address.");
      }

      const email = parsed.data.email.toLowerCase();
      const [user] = await runAuthOperation(
        "auth.reset-password.request-lookup",
        ERROR_CODES.AUTH_PASSWORD_RESET_ERROR,
        () => database.select().from(users).where(eq(users.email, email)).limit(1),
        { stage: "user_lookup" }
      );
      if (!user) {
        // Enumeration-safe no-op.
        return { status: true };
      }

      const rawToken = await issueVerificationToken(user.id, "reset", PASSWORD_RESET_TTL_MS);
      const appUrl = resolveAppUrl();
      const safeRedirect = sanitizeCallbackUrl(parsed.data.redirectTo, "/reset-password");
      const separator = safeRedirect.includes("?") ? "&" : "?";
      const resetUrl = `${appUrl}${safeRedirect}${separator}token=${encodeURIComponent(rawToken)}`;

      await sendAccountEmailSafely(
        { to: user.email, subject: "Reset your SEOFlow password", url: resetUrl, action: "reset" },
        "auth.password-reset-email"
      );

      return { status: true };
    },

    async resetPassword(input: { token: string; newPassword: string }): Promise<{ status: true }> {
      const parsed = resetPasswordSchema.safeParse(input);
      if (!parsed.success) {
        throw new AuthError(400, "VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "Please provide a valid password and reset link.");
      }

      const tokenHash = hashToken(parsed.data.token);
      const [record] = await runAuthOperation(
        "auth.reset-password.lookup",
        ERROR_CODES.AUTH_PASSWORD_RESET_ERROR,
        () => database.select().from(verifications).where(eq(verifications.value, tokenHash)).limit(1),
        { stage: "reset_token_lookup" }
      );

      if (!record || !record.identifier.startsWith("reset:") || record.expiresAt <= new Date()) {
        if (record) {
          await database.delete(verifications).where(eq(verifications.id, record.id)).catch(() => undefined);
        }
        throw new AuthError(400, "INVALID_OR_EXPIRED_TOKEN", "This password reset link is invalid or has expired. Please request a new one.");
      }

      const userId = record.identifier.slice("reset:".length);
      const passwordHash = await hashPasswordSafely(parsed.data.newPassword, "auth.reset-password.password-hash");
      const now = new Date();

      await runAuthOperation("auth.reset-password.apply", ERROR_CODES.AUTH_PASSWORD_RESET_ERROR, () => database.transaction(async (tx) => {
        const [existingCredential] = await tx
          .select({ id: accounts.id })
          .from(accounts)
          .where(and(eq(accounts.userId, userId), eq(accounts.providerId, "credential")))
          .limit(1);

        if (existingCredential) {
          await tx
            .update(accounts)
            .set({ password: passwordHash, updatedAt: now })
            .where(eq(accounts.id, existingCredential.id));
        } else {
          await tx.insert(accounts).values({
            id: randomUUID(),
            accountId: userId,
            providerId: "credential",
            userId,
            password: passwordHash,
            createdAt: now,
            updatedAt: now
          });
        }

        await tx.update(users).set({ emailVerified: true, updatedAt: now }).where(eq(users.id, userId));
        await tx.delete(verifications).where(eq(verifications.identifier, record.identifier));
        // Revoke existing sessions after a password change.
        await tx.delete(sessions).where(eq(sessions.userId, userId));
      }), { stage: "credential_update" });

      return { status: true };
    },

    async signInOrCreateGoogleUser(input: {
      googleSub: string;
      email: string;
      name: string;
      image?: string | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    }): Promise<{ user: AuthUser; session: AuthSession; sessionToken: string }> {
      const email = input.email.trim().toLowerCase();
      const displayName = input.name.trim() || email.split("@")[0] || "SEOFlow User";
      const now = new Date();

      const resolvedUser = await runAuthOperation("auth.oauth.google.user", ERROR_CODES.GOOGLE_OAUTH_ERROR, () => database.transaction(async (tx) => {
        const [linkedAccount] = await tx
          .select({ user: users })
          .from(accounts)
          .innerJoin(users, eq(users.id, accounts.userId))
          .where(and(eq(accounts.providerId, "google"), eq(accounts.accountId, input.googleSub)))
          .limit(1);

        if (linkedAccount) {
          return linkedAccount.user;
        }

        const [existingUser] = await tx
          .select()
          .from(users)
          .where(eq(users.email, email))
          .limit(1);

        if (existingUser) {
          await tx
            .insert(accounts)
            .values({
              id: randomUUID(),
              accountId: input.googleSub,
              providerId: "google",
              userId: existingUser.id,
              createdAt: now,
              updatedAt: now
            })
            .onConflictDoNothing();

          if (!existingUser.emailVerified || (!existingUser.image && input.image)) {
            const [updated] = await tx
              .update(users)
              .set({
                emailVerified: true,
                image: existingUser.image ?? input.image ?? null,
                updatedAt: now
              })
              .where(eq(users.id, existingUser.id))
              .returning();
            return updated ?? existingUser;
          }
          return existingUser;
        }

        const userId = randomUUID();
        const [insertedUser] = await tx
          .insert(users)
          .values({
            id: userId,
            name: displayName,
            email,
            emailVerified: true,
            image: input.image ?? null,
            createdAt: now,
            updatedAt: now
          })
          .returning();

        await tx.insert(accounts).values({
          id: randomUUID(),
          accountId: input.googleSub,
          providerId: "google",
          userId,
          createdAt: now,
          updatedAt: now
        });

        return insertedUser;
      }), { stage: "google_user_upsert" });

      const { session, sessionToken } = await createSessionForUser(resolvedUser.id, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent
      });

      return {
        user: toAuthUser(resolvedUser),
        session,
        sessionToken
      };
    }
  };
}

export const auth = createSeoFlowAuth(db);

export type Auth = typeof auth;
