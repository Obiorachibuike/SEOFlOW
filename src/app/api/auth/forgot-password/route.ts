import { auth } from "@/auth";
import { handleAuthRoute, readJsonObject } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.forgot-password", async () => {
    const body = await readJsonObject(request);
    await auth.requestPasswordReset({
      email: typeof body.email === "string" ? body.email : "",
      redirectTo: typeof body.redirectTo === "string" ? body.redirectTo : "/reset-password"
    });
    return Response.json({ ok: true }, { status: 200, headers: { "Cache-Control": "no-store" } });
  });
}
