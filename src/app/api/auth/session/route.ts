import { auth } from "@/auth";
import { handleAuthRoute } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.session", async () => {
    const session = await auth.getSession({ headers: request.headers });
    return Response.json(
      session
        ? {
            user: session.user,
            session: {
              id: session.session.id,
              expiresAt: session.session.expiresAt
            }
          }
        : { user: null, session: null },
      {
        status: 200,
        headers: { "Cache-Control": "private, no-store" }
      }
    );
  });
}
