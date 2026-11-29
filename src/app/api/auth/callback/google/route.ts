import {
  auth,
  buildSessionCookie,
  GOOGLE_OAUTH_STATE_COOKIE_NAME,
  parseCookie,
  resolveAppUrl,
  resolveAuthSecret,
  safeEqualStrings,
  sanitizeCallbackUrl,
  SESSION_TTL_SECONDS,
  verifySignedPayload
} from "@/auth";
import { extractRequestMeta } from "@/auth/http";
import { logger, errorDiagnostics } from "@/lib/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type GoogleOAuthState = {
  nonce: string;
  codeVerifier: string;
  callbackURL: string;
  expiresAt: number;
};

function clearOAuthStateCookie(): string {
  const parts = [
    `${GOOGLE_OAUTH_STATE_COOKIE_NAME}=`,
    "Path=/api/auth/callback/google",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0"
  ];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  return parts.join("; ");
}

function redirectFailure(appUrl: string, reason: string): Response {
  const destination = new URL("/login", appUrl);
  destination.searchParams.set("error", reason);
  const headers = new Headers({
    Location: destination.toString(),
    "Cache-Control": "no-store",
    "Set-Cookie": clearOAuthStateCookie()
  });
  return new Response(null, { status: 302, headers });
}

export async function GET(request: Request): Promise<Response> {
  const appUrl = resolveAppUrl();
  const requestUrl = new URL(request.url);
  const state = requestUrl.searchParams.get("state");
  const code = requestUrl.searchParams.get("code");
  const oauthError = requestUrl.searchParams.get("error");
  const storedState = parseCookie(request.headers.get("cookie"), GOOGLE_OAUTH_STATE_COOKIE_NAME);

  if (oauthError || !code || !state || !storedState || !safeEqualStrings(state, storedState)) {
    return redirectFailure(appUrl, "oauth_failed");
  }

  let secret: string;
  try {
    secret = resolveAuthSecret();
  } catch {
    return redirectFailure(appUrl, "oauth_failed");
  }

  const decoded = verifySignedPayload<GoogleOAuthState>(state, secret);
  if (
    !decoded ||
    typeof decoded.codeVerifier !== "string" ||
    typeof decoded.expiresAt !== "number" ||
    decoded.expiresAt < Date.now()
  ) {
    return redirectFailure(appUrl, "oauth_failed");
  }

  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return redirectFailure(appUrl, "oauth_failed");
  }

  try {
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: `${appUrl}/api/auth/callback/google`,
        grant_type: "authorization_code",
        code_verifier: decoded.codeVerifier
      }),
      signal: AbortSignal.timeout(15_000)
    });

    if (!tokenResponse.ok) {
      return redirectFailure(appUrl, "oauth_failed");
    }

    const tokens = (await tokenResponse.json()) as { access_token?: unknown };
    if (typeof tokens.access_token !== "string" || !tokens.access_token) {
      return redirectFailure(appUrl, "oauth_failed");
    }

    const profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000)
    });

    if (!profileResponse.ok) {
      return redirectFailure(appUrl, "oauth_failed");
    }

    const profile = (await profileResponse.json()) as {
      sub?: unknown;
      email?: unknown;
      email_verified?: unknown;
      name?: unknown;
      picture?: unknown;
    };

    if (
      typeof profile.sub !== "string" ||
      !profile.sub ||
      typeof profile.email !== "string" ||
      !profile.email ||
      profile.email_verified !== true
    ) {
      return redirectFailure(appUrl, "oauth_failed");
    }

    const meta = extractRequestMeta(request);
    const signedIn = await auth.signInOrCreateGoogleUser({
      googleSub: profile.sub,
      email: profile.email,
      name: typeof profile.name === "string" ? profile.name : profile.email.split("@")[0] ?? "User",
      image: typeof profile.picture === "string" ? profile.picture : null,
      ...meta
    });

    const destination = new URL(sanitizeCallbackUrl(decoded.callbackURL, "/dashboard"), appUrl);
    const headers = new Headers({
      Location: destination.toString(),
      "Cache-Control": "no-store"
    });
    headers.append("Set-Cookie", clearOAuthStateCookie());
    headers.append("Set-Cookie", buildSessionCookie(signedIn.sessionToken, SESSION_TTL_SECONDS));
    return new Response(null, { status: 302, headers });
  } catch (error) {
    logger.error("AUTH_GOOGLE_OAUTH_FAILED", {
      operation: "auth.oauth.google.callback",
      ...errorDiagnostics(error)
    });
    return redirectFailure(appUrl, "oauth_failed");
  }
}
