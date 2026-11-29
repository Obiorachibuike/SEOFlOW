/**
 * Browser-side authentication client for SEOFlow's standard cookie-session API.
 *
 * Uses relative same-origin `/api/auth/*` endpoints so requests work across
 * local development, preview deployments and production origins without CORS.
 */

export type AuthClientError = {
  code?: string;
  message: string;
  referenceId?: string;
  status: number;
};

export type AuthClientResult<T> =
  | { data: T; error: null }
  | { data: null; error: AuthClientError };

async function postAuth<T>(path: string, body?: Record<string, unknown>): Promise<AuthClientResult<T>> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });

  let payload: Record<string, unknown> | null = null;
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    return {
      data: null,
      error: {
        code: typeof payload?.code === "string" ? payload.code : undefined,
        message:
          typeof payload?.message === "string"
            ? payload.message
            : typeof payload?.error === "string"
              ? payload.error
              : "Authentication request failed.",
        referenceId: typeof payload?.referenceId === "string" ? payload.referenceId : undefined,
        status: response.status
      }
    };
  }

  return { data: (payload ?? {}) as T, error: null };
}

export const authClient = {
  signIn: {
    async email(input: { email: string; password: string; callbackURL?: string }) {
      return postAuth<{ user: { id: string; name: string; email: string; emailVerified: boolean } }>("/api/auth/sign-in", {
        email: input.email,
        password: input.password
      });
    },

    async social(input: { provider: "google"; callbackURL?: string }) {
      const result = await postAuth<{ url: string }>(`/api/auth/${encodeURIComponent(input.provider)}`, {
        callbackURL: input.callbackURL ?? "/dashboard"
      });
      if (result.error) return result;
      const url = result.data?.url;
      if (typeof url === "string" && url.startsWith("https://accounts.google.com/")) {
        window.location.assign(url);
        return result;
      }
      return {
        data: null,
        error: {
          code: "AUTH_OAUTH_ERROR",
          message: "Google sign-in returned an invalid authorization URL.",
          status: 502
        }
      };
    }
  },

  signUp: {
    async email(input: { name: string; email: string; password: string; callbackURL?: string }) {
      return postAuth<{
        user: { id: string; name: string; email: string; emailVerified: boolean } | null;
        requiresEmailVerification: boolean;
      }>("/api/auth/sign-up", input);
    }
  },

  async signOut() {
    return postAuth<{ ok: boolean }>("/api/auth/sign-out");
  },

  async getSession() {
    const response = await fetch("/api/auth/session", {
      method: "GET",
      credentials: "same-origin",
      headers: { accept: "application/json" }
    });
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok) {
      return {
        data: null,
        error: {
          code: typeof payload?.code === "string" ? payload.code : undefined,
          message: typeof payload?.message === "string" ? payload.message : "Could not check session.",
          referenceId: typeof payload?.referenceId === "string" ? payload.referenceId : undefined,
          status: response.status
        }
      };
    }
    return { data: payload, error: null };
  },

  async requestPasswordReset(input: { email: string; redirectTo?: string }) {
    return postAuth<{ ok: boolean }>("/api/auth/forgot-password", input);
  },

  async resetPassword(input: { newPassword: string; token: string }) {
    return postAuth<{ ok: boolean }>("/api/auth/reset-password", input);
  },

  async resendVerification(input: { email: string; callbackURL?: string }) {
    return postAuth<{ ok: boolean }>("/api/auth/resend-verification", input);
  }
};
