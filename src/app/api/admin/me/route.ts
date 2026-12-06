import { currentAdmin } from "@/server/admin/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/admin/me — who am I, or 401 (no cookie / expired session). */
export async function GET(req: Request) {
  const actor = await currentAdmin(req);
  if (!actor) {
    return Response.json(
      { error: { code: "unauthorized", message: "Log in first", retryable: false } },
      { status: 401 },
    );
  }
  return Response.json({ email: actor.email, role: actor.role });
}
