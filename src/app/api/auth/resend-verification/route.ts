import { auth } from "@/auth";
import { handleAuthRoute, readJsonObject } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.resend-verification", async () => {
    const body = await readJsonObject(request);
    await auth.resendVerificationEmail({
      email: typeof body.email === "string" ? body.email : "",
      callbackURL: typeof body.callbackURL === "string" ? body.callbackURL : undefined
    });
    return Response.json({ ok: true }, { status: 200, headers: { "Cache-Control": "no-store" } });
  });
}
