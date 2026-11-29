import { auth, sanitizeCallbackUrl } from "@/auth";
import { handleAuthRoute, readJsonObject } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.forgot-password", async () => {
    const body = await readJsonObject(request);
    // Only same-origin relative paths are honoured so the reset email can
    // never become an open redirect to an attacker-controlled host.
    await auth.requestPasswordReset({
      email: typeof body.email === "string" ? body.email : "",
      redirectTo: sanitizeCallbackUrl(
        typeof body.redirectTo === "string" ? body.redirectTo : "/reset-password",
        "/reset-password"
      )
    });
    return Response.json({ ok: true }, { status: 200, headers: { "Cache-Control": "no-store" } });
  });
}
