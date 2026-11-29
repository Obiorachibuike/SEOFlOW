import { createHash, randomBytes } from "node:crypto";
import {
  AuthError,
  GOOGLE_OAUTH_STATE_COOKIE_NAME,
  resolveAppUrl,
  resolveAuthSecret,
  sanitizeCallbackUrl,
  signPayload
} from "@/auth";
import { handleAuthRoute } from "@/auth/http";
import { readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function buildGoogleAuthStart(callbackURL: string): { url: string; stateCookie: string } {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new AuthError(503, "OAUTH_NOT_CONFIGURED", "Google sign-in is not configured for this deployment.");
  }

  const secret = resolveAuthSecret();
  const appUrl = resolveAppUrl();
  const redirectUri = `${appUrl}/api/auth/callback/google`;

  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = signPayload(
    {
      nonce: randomBytes(24).toString("base64url"),
      codeVerifier,
      callbackURL: sanitizeCallbackUrl(callbackURL, "/dashboard"),
      expiresAt: Date.now() + 10 * 60_000
    },
    secret
  );

  const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authorization.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account"
  }).toString();

  const cookieParts = [
    `${GOOGLE_OAUTH_STATE_COOKIE_NAME}=${encodeURIComponent(state)}`,
    "Path=/api/auth/callback/google",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=600"
  ];
  if (process.env.NODE_ENV === "production") cookieParts.push("Secure");

  return { url: authorization.toString(), stateCookie: cookieParts.join("; ") };
}

export async function GET(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.oauth.google.start", async () => {
    const callbackURL = new URL(request.url).searchParams.get("callbackURL") ?? "/dashboard";
    const { url, stateCookie } = buildGoogleAuthStart(callbackURL);
    return new Response(null, {
      status: 302,
      headers: {
        Location: url,
        "Cache-Control": "no-store",
        "Set-Cookie": stateCookie
      }
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.oauth.google.start", async () => {
    let callbackURL = "/dashboard";
    const contentLength = request.headers.get("content-length");
    if (contentLength !== "0" && request.body) {
      const body = (await readJson(request, 8_192).catch(() => ({}))) as Record<string, unknown>;
      if (typeof body.callbackURL === "string") callbackURL = body.callbackURL;
    }
    const { url, stateCookie } = buildGoogleAuthStart(callbackURL);
    return Response.json(
      { url },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": stateCookie
        }
      }
    );
  });
}
