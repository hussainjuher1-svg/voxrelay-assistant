/**
 * Admin route protection (§12).
 *
 * Phase R0: the shared ADMIN_TOKEN is a development convenience and is no
 * longer accepted in production builds — every admin route answers 404 there
 * until R1 ships a real login (session + role). In development/test the token
 * path stays available (and still requires ADMIN_TOKEN to be set), so local
 * tooling and the existing tests keep working.
 */
export function adminMode(): "login-required" | "dev-token" | "unconfigured" {
  const prod = process.env.NODE_ENV === "production";
  if (prod) return "login-required";
  return process.env.ADMIN_TOKEN ? "dev-token" : "unconfigured";
}

export function requireAdmin(req: Request): Response | null {
  const mode = adminMode();

  if (mode === "login-required") {
    // Deliberately indistinguishable from a missing route.
    return Response.json(
      { error: { code: "not_found", message: "Not found", retryable: false } },
      { status: 404 },
    );
  }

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
