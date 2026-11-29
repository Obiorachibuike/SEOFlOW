import { auth, buildSessionCookie, SESSION_TTL_SECONDS } from "@/auth";
import { extractRequestMeta, handleAuthRoute, readJsonObject } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.signin", async () => {
    const body = await readJsonObject(request);
    const meta = extractRequestMeta(request);
    const result = await auth.signInEmail({
      email: typeof body.email === "string" ? body.email : "",
      password: typeof body.password === "string" ? body.password : "",
      ...meta
    });

    const headers = new Headers({
      "Cache-Control": "no-store",
      "Set-Cookie": buildSessionCookie(result.sessionToken, SESSION_TTL_SECONDS)
    });

    return Response.json(
      {
        user: result.user,
        session: {
          id: result.session.id,
          expiresAt: result.session.expiresAt
        }
      },
      { status: 200, headers }
    );
  });
}
