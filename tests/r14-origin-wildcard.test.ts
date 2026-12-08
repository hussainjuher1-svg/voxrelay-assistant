/**
 * R14 — a wildcard origin entry, and why it is opt-in.
 *
 * The preview sandbox mints a fresh host per session, so an exact allowlist
 * cannot name it. R1-FIX solved that by trusting every *.e2b.app origin, which
 * R1-HARDEN had to remove because it trusted any sandbox on the internet. This
 * keeps the strict production rule and adds the smallest escape hatch: an
 * operator-written `https://*.e2b.app` entry in APP_ORIGINS.
 *
 * The security-relevant assertions are the NEGATIVE ones — a wildcard must not
 * leak across schemes, must not match a lookalike host, and must not exist at
 * all unless someone wrote it down.
 */
import { afterEach, describe, expect, it } from "vitest";
import { checkOrigin, originAllowed } from "@/server/http/origin";
import { configProblems } from "@/server/startup";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

const prod = { origin: "https://3000-abc123.e2b.app", host: "127.0.0.1:3000",
  forwardedHost: null, forwardedProto: "https", protocol: "http", env: "production" };

describe("R14 — wildcard origin entries", () => {
  it("exact entries still match, and nothing else does", () => {
    const list = ["https://app.example.org"];
    expect(originAllowed("https://app.example.org", list)).toBe(true);
    expect(originAllowed("https://app.example.org/", list)).toBe(true);
    expect(originAllowed("https://other.example.org", list)).toBe(false);
  });

  it("a wildcard admits one subdomain level and requires the same scheme", () => {
    const list = ["https://*.e2b.app"];
    expect(originAllowed("https://3000-abc123.e2b.app", list)).toBe(true);
    expect(originAllowed("https://a.b.e2b.app", list)).toBe(true);
    /* scheme must match, or http could impersonate the https allowlist */
    expect(originAllowed("http://3000-abc123.e2b.app", list)).toBe(false);
    /* dot boundary: a lookalike host is not a subdomain */
    expect(originAllowed("https://evil-e2b.app", list)).toBe(false);
    expect(originAllowed("https://e2b.app", list)).toBe(false);
    expect(originAllowed("https://e2b.app.evil.com", list)).toBe(false);
  });

  it("production admits a preview host ONLY when the wildcard is configured", () => {
    process.env.APP_ORIGINS = "https://app.example.org";
    expect(checkOrigin(prod)).toEqual({ allowed: false, reason: "origin-not-in-app-origins" });

    process.env.APP_ORIGINS = "https://app.example.org,https://*.e2b.app";
    expect(checkOrigin(prod).allowed).toBe(true);
  });

  it("a configured wildcard does not loosen anything for other hosts", () => {
    process.env.APP_ORIGINS = "https://*.e2b.app";
    expect(checkOrigin({ ...prod, origin: "https://evil.example.com" }).allowed).toBe(false);
    expect(checkOrigin({ ...prod, origin: "http://3000-abc123.e2b.app" }).allowed).toBe(false);
  });

  it("startup accepts a wildcard entry in production instead of calling it invalid", () => {
    (process.env as Record<string, string>).NODE_ENV = "production";
    process.env.DATABASE_URL = "postgres://x/y";
    process.env.SESSION_SECRET = "a".repeat(40);
    process.env.APP_ORIGINS = "https://*.e2b.app";
    const { problems } = configProblems();
    const originProblems = problems.filter((p) => p.name === "APP_ORIGINS");
    expect(originProblems, JSON.stringify(originProblems)).toEqual([]);
  });

  it("startup still refuses an http wildcard in production", () => {
    (process.env as Record<string, string>).NODE_ENV = "production";
    process.env.DATABASE_URL = "postgres://x/y";
    process.env.SESSION_SECRET = "a".repeat(40);
    process.env.APP_ORIGINS = "http://*.e2b.app";
    const { problems } = configProblems();
    expect(problems.some((p) => p.name === "APP_ORIGINS")).toBe(true);
  });

  it("startup still refuses a bare wildcard with no host anchor", () => {
    (process.env as Record<string, string>).NODE_ENV = "production";
    process.env.DATABASE_URL = "postgres://x/y";
    process.env.SESSION_SECRET = "a".repeat(40);
    for (const bad of ["https://*", "*", "https://*.", "*.e2b.app"]) {
      process.env.APP_ORIGINS = bad;
      const { problems } = configProblems();
      expect(problems.some((p) => p.name === "APP_ORIGINS"), bad).toBe(true);
    }
  });
});
