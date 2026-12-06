/**
 * Admin route protection (§12): ADMIN_TOKEN bearer auth.
 * ASSUMPTION: token auth until the host app supplies real auth (per spec).
 */
export function requireAdmin(req: Request): Response | null {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) {
    return Response.json(
      {
        error: {
          code: "admin_not_configured",
          message: "ADMIN_TOKEN is not set on the server",
          retryable: false,
        },
      },
      { status: 503 },
    );
  }
  const auth = req.headers.get("authorization");
  if (auth !== `Bearer ${expected}`) {
    return Response.json(
      {
        error: {
          code: "unauthorized",
          message: "Missing or invalid admin token",
          retryable: false,
        },
      },
      { status: 401 },
    );
  }
  return null;
}
