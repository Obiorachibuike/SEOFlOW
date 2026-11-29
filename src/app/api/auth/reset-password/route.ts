import { auth } from "@/auth";
import { handleAuthRoute, readJsonObject } from "@/auth/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleAuthRoute(request, "auth.reset-password", async () => {
    const body = await readJsonObject(request);
    await auth.resetPassword({
      token: typeof body.token === "string" ? body.token : "",
      newPassword: typeof body.newPassword === "string" ? body.newPassword : ""
    });
    return Response.json({ ok: true }, { status: 200, headers: { "Cache-Control": "no-store" } });
  });
}
