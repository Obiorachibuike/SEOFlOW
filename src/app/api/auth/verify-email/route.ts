import {
  auth,
  buildSessionCookie,
  isAuthError,
  resolveAppUrl,
  sanitizeCallbackUrl,
  SESSION_TTL_SECONDS
} from "@/auth";
import { extractRequestMeta, handleAuthRoute, readJsonObject } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.verify-email", async () => {
    const url = new URL(request.url);
    const token = url.searchParams.get("token") ?? "";
    const callbackURL = sanitizeCallbackUrl(url.searchParams.get("callbackURL"), "/dashboard");
    const appUrl = resolveAppUrl();
    const meta = extractRequestMeta(request);

    try {
      const result = await auth.verifyEmail({ token, ...meta });
      const destination = new URL(callbackURL, appUrl);
      const headers = new Headers({
        Location: destination.toString(),
        "Cache-Control": "no-store",
        "Set-Cookie": buildSessionCookie(result.sessionToken, SESSION_TTL_SECONDS)
      });
      return new Response(null, { status: 302, headers });
    } catch (error) {
      if (isAuthError(error)) {
        const destination = new URL("/verify-email?error=invalid_token", appUrl);
        return Response.redirect(destination, 302);
      }
      throw error;
    }
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.verify-email", async () => {
    const body = await readJsonObject(request);
    const meta = extractRequestMeta(request);
    const result = await auth.verifyEmail({
      token: typeof body.token === "string" ? body.token : "",
      ...meta
    });

    return Response.json(
      { ok: true, user: result.user },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": buildSessionCookie(result.sessionToken, SESSION_TTL_SECONDS)
        }
      }
    );
  });
}
