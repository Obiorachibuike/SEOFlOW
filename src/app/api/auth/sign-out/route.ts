import { auth, buildClearSessionCookie } from "@/auth";
import { handleAuthRoute } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.signout", async () => {
    await auth.signOut({ headers: request.headers });
    return Response.json(
      { ok: true },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": buildClearSessionCookie()
        }
      }
    );
  });
}
