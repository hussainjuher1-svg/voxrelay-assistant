import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { adminUsers } from "@/db/schema";
import {
  adminSessionCookie,
  audit,
  clearLoginFailures,
  createSession,
  loginRateState,
  recordLoginFailure,
  verifyPassword,
} from "@/server/admin/auth";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(200),
});

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return req.headers.get("x-real-ip") ?? "unknown";
}

/** POST /api/admin/login — email + password → HttpOnly session cookie. */
export async function POST(req: Request) {
  const ip = clientIp(req);
  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await req.json());
  } catch {
    return Response.json(
      { error: { code: "invalid_request", message: "email and password required", retryable: false } },
      { status: 400 },
    );
  }

  const email = body.email.trim().toLowerCase();
  const key = `${ip}|${email}`;
  const rate = loginRateState(key);
  if (rate.blocked) {
    log("admin.login_rate_limited", { ip });
    return Response.json(
      {
        error: {
          code: "rate_limited",
          message: `Too many attempts. Try again in ${rate.retryAfterSeconds}s.`,
          retryable: true,
        },
      },
      { status: 429, headers: { "retry-after": String(rate.retryAfterSeconds) } },
    );
  }

  const db = getDb();
  const rows = await db
    .select()
    .from(adminUsers)
    .where(eq(adminUsers.email, email))
    .limit(1);
  const user = rows[0];

  // Same answer for "no such user" and "wrong password" — no account probing.
  const ok = user ? await verifyPassword(user.passwordHash, body.password) : false;
  if (!user || !ok || user.disabledAt) {
    recordLoginFailure(key);
    log("admin.login_failed", { ip, email });
    return Response.json(
      { error: { code: "invalid_credentials", message: "Email or password is wrong", retryable: false } },
      { status: 401 },
    );
  }

  clearLoginFailures(key);
  const { token } = await createSession(user.id, ip);
  await audit({ id: user.id, email: user.email, role: user.role }, "admin.login", {
    targetType: "admin_user",
    targetId: user.id,
  });
  log("admin.login_ok", { email: user.email });

  return Response.json(
    { ok: true, email: user.email, role: user.role },
    { headers: { "Set-Cookie": adminSessionCookie(token) } },
  );
}
