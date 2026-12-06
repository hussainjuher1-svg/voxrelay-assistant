import { audit, clearAdminSessionCookie, currentAdmin, destroySession } from "@/server/admin/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/admin/logout — ends the session row and clears the cookie. */
export async function POST(req: Request) {
  const actor = await currentAdmin(req);
  await destroySession(req);
  if (actor) await audit(actor, "admin.logout", { targetType: "admin_user", targetId: actor.id });
  return Response.json({ ok: true }, { headers: { "Set-Cookie": clearAdminSessionCookie() } });
}
