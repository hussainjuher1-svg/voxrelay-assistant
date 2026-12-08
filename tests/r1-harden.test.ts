/**
 * R1-HARDEN — production is strict, development is convenient.
 *
 * Three things are pinned here:
 *
 *   origin policy   production allows ONLY APP_ORIGINS; loopback and *.e2b.app
 *                   are development conveniences, not production trust
 *   cookie/CSP      production always sets Secure + upgrade-insecure-requests,
 *                   even when the request itself arrived over http (TLS ends at
 *                   the proxy); development follows the real scheme
 *   startup gate    production refuses to start without APP_ORIGINS, real
 *                   encryption keys, an admin account and a notification
 *                   channel; development only warns
 *
 * NODE_ENV is read-only in @types/node, so it is flipped through a cast and
 * always restored.
 */
import "dotenv/config";
import { afterEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { checkOrigin, secureTransport } from "@/server/http/origin";
import {
  adminCredentialStatus,
  assertStartupConfigDeep,
  configProblems,
} from "@/server/startup";

const env = process.env as Record<string, string | undefined>;
const TOUCHED = [
  "NODE_ENV",
  "APP_ORIGINS",
  "APP_ORIGIN",
  "BOOKING_ENCRYPTION_KEY",
  "BOOKING_HASH_KEY",
  "BOOKING_ENCRYPTION_KEY_PREVIOUS",
  "NOTIFY_WEBHOOK_URL",
  "NOTIFY_WEBHOOK_SECRET",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASS",
  "NOTIFY_EMAIL_FROM",
  "NOTIFY_EMAIL_TO",
] as const;

const saved = new Map<string, string | undefined>();

function snapshot() {
  for (const key of TOUCHED) saved.set(key, env[key]);
}

function restore() {
  for (const key of TOUCHED) {
    const value = saved.get(key);
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  saved.clear();
}

snapshot();

afterEach(() => {
  restore();
  snapshot();
});

/** Set exactly this environment (everything else in TOUCHED is cleared). */
function useEnv(values: Record<string, string | undefined>) {
  for (const key of TOUCHED) delete env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) env[key] = value;
  }
}

const PROD = { NODE_ENV: "production" } as const;
const DEV = { NODE_ENV: "development" } as const;

const KEY = "a".repeat(64); // 32 bytes, hex
const KEY2 = "b".repeat(64);

const PREVIEW = "https://3000-abcdefghijklmnop.e2b.app";
const LOOPBACK = "http://127.0.0.1:3000";
const FOREIGN = "https://evil.example";

function verdict(origin: string, extra: { host?: string | null } = {}) {
  return checkOrigin({
    origin,
    host: extra.host ?? "app.example.com",
    forwardedHost: null,
    forwardedProto: null,
    protocol: "https",
  });
}

describe("R1-HARDEN 1 — origin policy", () => {
  it("production: an origin listed in APP_ORIGINS is allowed", () => {
    useEnv({ ...PROD, APP_ORIGINS: "https://app.example.com" });
    const result = verdict("https://app.example.com");
    expect(result).toEqual({ allowed: true, reason: "origin-in-app-origins" });
  });

  it("production: a foreign origin is rejected even when it matches Host", () => {
    // host is app.example.com, so this also proves the old host-match rule is gone
    useEnv({ ...PROD, APP_ORIGINS: "https://app.example.com" });
    expect(verdict(FOREIGN, { host: "evil.example" })).toEqual({
      allowed: false,
      reason: "origin-not-in-app-origins",
    });
  });

  it("production: a loopback origin is rejected (accepted in development)", () => {
    useEnv({ ...PROD, APP_ORIGINS: "https://app.example.com" });
    expect(verdict(LOOPBACK, { host: "127.0.0.1:3000" })).toEqual({
      allowed: false,
      reason: "origin-not-in-app-origins",
    });

    useEnv({ ...DEV, APP_ORIGINS: "https://app.example.com" });
    expect(verdict(LOOPBACK, { host: "127.0.0.1:3000" }).allowed).toBe(true);
  });

  it("production: a *.e2b.app preview origin is rejected (accepted in development)", () => {
    useEnv({ ...PROD, APP_ORIGINS: "https://app.example.com" });
    expect(verdict(PREVIEW, { host: "127.0.0.1:3000" }).allowed).toBe(false);

    useEnv({ ...DEV, APP_ORIGINS: "https://app.example.com" });
    expect(verdict(PREVIEW, { host: "127.0.0.1:3000" }).allowed).toBe(true);
  });

  it("production: the same preview origin is allowed once it is in APP_ORIGINS", () => {
    // this is exactly how this sandbox runs: production build, preview origin listed
    useEnv({ ...PROD, APP_ORIGINS: `${PREVIEW},https://app.example.com` });
    expect(verdict(PREVIEW, { host: "127.0.0.1:3000" })).toEqual({
      allowed: true,
      reason: "origin-in-app-origins",
    });
  });

  it("development: a same-host origin is still allowed, a foreign one is not", () => {
    useEnv(DEV);
    expect(verdict("https://app.example.com").allowed).toBe(true);
    expect(verdict(FOREIGN).allowed).toBe(false);
  });

  it("both modes: no Origin header is allowed (curl, server-to-server)", () => {
    useEnv({ ...PROD, APP_ORIGINS: "https://app.example.com" });
    expect(checkOrigin({ origin: null, host: "app.example.com", forwardedHost: null, forwardedProto: null, protocol: "https" })).toEqual({
      allowed: true,
      reason: "no-origin-header",
    });
  });
});

describe("R1-HARDEN 2 — cookies and CSP are always secure in production", () => {
  const mw = (init: { headers?: Record<string, string>; path?: string; proto?: string } = {}) => {
    const headers = new Headers(init.headers ?? {});
    const req = new NextRequest(`${init.proto ?? "http"}://localhost:3000${init.path ?? "/"}`, {
      method: "GET",
      headers,
    });
    return middleware(req);
  };

  it("secureTransport: production is secure regardless of the request scheme", () => {
    expect(secureTransport({ https: false, env: "production" })).toBe(true);
    expect(secureTransport({ https: false, env: "development" })).toBe(false);
    expect(secureTransport({ https: true, env: "development" })).toBe(true);
  });

  it("production: an http request still gets Secure cookie, upgrade-insecure-requests and HSTS", async () => {
    useEnv({ ...PROD, APP_ORIGINS: "https://app.example.com" });
    const res = await mw({ proto: "http" });
    const cookie = res.headers.get("set-cookie") ?? "";
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(cookie).toMatch(/voxrelay_csrf=/);
    expect(cookie.toLowerCase()).toContain("secure");
    expect(csp).toContain("upgrade-insecure-requests");
    expect(res.headers.get("strict-transport-security")).toMatch(/max-age=31536000/);
  });

  it("development: an http request gets neither Secure nor upgrade-insecure-requests", async () => {
    useEnv(DEV);
    const res = await mw({ proto: "http" });
    const cookie = res.headers.get("set-cookie") ?? "";
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(cookie).toMatch(/voxrelay_csrf=/);
    expect(cookie.toLowerCase()).not.toContain("secure");
    expect(csp).not.toContain("upgrade-insecure-requests");
    expect(res.headers.get("strict-transport-security")).toBeNull();
  });

  it("development over https: the cookie is Secure again (real scheme wins)", async () => {
    useEnv(DEV);
    const res = await mw({ proto: "https" });
    expect((res.headers.get("set-cookie") ?? "").toLowerCase()).toContain("secure");
    expect(res.headers.get("content-security-policy") ?? "").toContain("upgrade-insecure-requests");
  });
});

describe("R1-HARDEN 3 — the startup gate", () => {
  const minimalProd = () => ({
    ...PROD,
    DATABASE_URL: "postgres://x/y",
    SESSION_SECRET: "s".repeat(48),
    /* R13: NOT app.example.com — that is the documented placeholder and is now
     * a fatal problem in production. A real deployment origin. */
    APP_ORIGINS: "https://clinic.voxrelay.app",
    BOOKING_ENCRYPTION_KEY: KEY,
    BOOKING_HASH_KEY: KEY2,
    NOTIFY_WEBHOOK_URL: "https://hooks.example.com/voxrelay",
  });

  it("production: a complete configuration has no fatal problems", () => {
    useEnv(minimalProd());
    const report = configProblems();
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("production: APP_ORIGINS is required and named in the message", () => {
    const values: Record<string, string> = { ...minimalProd() };
    delete values.APP_ORIGINS;
    useEnv(values);
    const report = configProblems();
    expect(report.ok).toBe(false);
    expect(report.problems.map((p) => p.name)).toContain("APP_ORIGINS");
    expect(report.problems.find((p) => p.name === "APP_ORIGINS")!.message).toMatch(/APP_ORIGINS=/);
  });

  it("production: an http origin in APP_ORIGINS is fatal", () => {
    useEnv({ ...minimalProd(), APP_ORIGINS: "http://localhost:3000" });
    const report = configProblems();
    expect(report.ok).toBe(false);
    expect(report.problems.map((p) => p.name)).toContain("APP_ORIGINS");
  });

  it("production: missing encryption keys are fatal; development only warns", () => {
    const values: Record<string, string> = { ...minimalProd() };
    delete values.BOOKING_ENCRYPTION_KEY;
    delete values.BOOKING_HASH_KEY;
    useEnv(values);
    expect(configProblems().problems.map((p) => p.name)).toContain("BOOKING_ENCRYPTION_KEY");

    useEnv({ ...DEV, DATABASE_URL: "postgres://x/y", SESSION_SECRET: "s".repeat(48) });
    const dev = configProblems();
    expect(dev.ok).toBe(true);
    expect(dev.warnings.map((w) => w.name)).toContain("BOOKING_ENCRYPTION_KEY");
  });

  it("production: no notification channel is fatal; development only warns", () => {
    const values: Record<string, string> = { ...minimalProd() };
    delete values.NOTIFY_WEBHOOK_URL;
    useEnv(values);
    expect(configProblems().problems.map((p) => p.name)).toContain("NOTIFY_WEBHOOK_URL");

    useEnv({ ...DEV, DATABASE_URL: "postgres://x/y", SESSION_SECRET: "s".repeat(48) });
    expect(configProblems().warnings.map((w) => w.name)).toContain("NOTIFY_WEBHOOK_URL");
  });

  it("production: no admin account stops the start with ADMIN_PASSWORD_HASH", async () => {
    useEnv(minimalProd());
    await expect(assertStartupConfigDeep(async () => 0)).rejects.toThrow(/ADMIN_PASSWORD_HASH/);
    await expect(assertStartupConfigDeep(async () => 1)).resolves.toBeUndefined();
  });

  it("production: an unreadable admin_users table is reported, not swallowed", async () => {
    useEnv(minimalProd());
    const status = await adminCredentialStatus(async () => {
      throw new Error("relation \"admin_users\" does not exist");
    });
    expect(status.ok).toBe(false);
    expect(status.message).toMatch(/admin_users|admin:create/);
  });

  it("development never blocks on the admin account", async () => {
    useEnv({ ...DEV, DATABASE_URL: "postgres://x/y", SESSION_SECRET: "s".repeat(48) });
    await expect(assertStartupConfigDeep(async () => 0)).resolves.toBeUndefined();
  });
});
