import { auth, buildSessionCookie, SESSION_TTL_SECONDS } from "@/auth";
import { extractRequestMeta, handleAuthRoute, readJsonObject } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.signup", async () => {
    const body = await readJsonObject(request);
    const meta = extractRequestMeta(request);
    const result = await auth.signUpEmail({
      name: typeof body.name === "string" ? body.name : "",
      email: typeof body.email === "string" ? body.email : "",
      password: typeof body.password === "string" ? body.password : "",
      callbackURL: typeof body.callbackURL === "string" ? body.callbackURL : undefined,
      ...meta
    });

    const headers = new Headers({ "Cache-Control": "no-store" });
    if (result.sessionToken) {
      headers.append("Set-Cookie", buildSessionCookie(result.sessionToken, SESSION_TTL_SECONDS));
    }

    return Response.json(
      {
        user: result.user,
        requiresEmailVerification: result.requiresEmailVerification
      },
      { status: 201, headers }
    );
  });
}
