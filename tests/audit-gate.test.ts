/**
 * The audit gate must still FAIL. An exception list that swallows everything is
 * worse than no gate at all, because it looks like coverage.
 *
 * These tests feed the script synthetic audit reports — a brand-new advisory on
 * an excused package, a HIGH on a package nobody has reviewed, a lapsed
 * exception — and assert it exits non-zero for each. Only the exact documented
 * chain is allowed through.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = "scripts/audit-gate.mjs";
const dir = mkdtempSync(path.join(tmpdir(), "audit-"));

function run(report: unknown): { code: number; out: string } {
  const f = path.join(dir, `r-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(f, JSON.stringify(report));
  const r = spawnSync(process.execPath, [SCRIPT, f], { encoding: "utf8" });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
}

/** an advisory object shaped like npm's `via` entries */
const adv = (title: string) => ({ title, severity: "high", url: "", name: title });

describe("audit-gate — it still fails", () => {
  it("lets the documented sharp/tar chain through", () => {
    const { code } = run({
      vulnerabilities: {
        sharp: { severity: "high", via: [adv("sharp inherited vulnerabilities in libvips: CVE-1")], isDirect: false },
        "@huggingface/transformers": { severity: "high", via: ["sharp"], isDirect: true },
        tar: { severity: "high", via: [adv("node-tar: something new")], isDirect: false },
      },
    });
    expect(code).toBe(0);
  });

  it("FAILS on a new advisory for a package nobody reviewed", () => {
    const { code, out } = run({
      vulnerabilities: {
        lodash: { severity: "high", via: [adv("Prototype pollution in lodash")], isDirect: true },
      },
    });
    expect(code).toBe(1);
    expect(out).toMatch(/lodash/);
    expect(out).toMatch(/unexcused/i);
  });

  it("FAILS on a CRITICAL anywhere, even on an excused package", () => {
    const { code } = run({
      vulnerabilities: {
        sharp: {
          severity: "critical",
          via: [{ title: "something awful", severity: "critical" }],
          isDirect: false,
        },
      },
    });
    expect(code).toBe(1);
  });

  it("FAILS on a sharp advisory whose title is not one of the documented ones", () => {
    /* the exception names the three advisory families; a fourth must not be
     * absorbed by matching on the package name alone */
    const { code, out } = run({
      vulnerabilities: {
        sharp: { severity: "high", via: [adv("sharp: arbitrary code execution in resize()")], isDirect: false },
      },
    });
    expect(code).toBe(1);
    expect(out).toMatch(/arbitrary code execution/);
  });

  it("FAILS when the report cannot be read", () => {
    const r = spawnSync(process.execPath, [SCRIPT, path.join(dir, "nope.json")], {
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
  });

  it("has no already-lapsed exception, which would silently stop applying", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const dates = [...src.matchAll(/until: "(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]!);
    expect(dates.length).toBeGreaterThan(0);
    const today = new Date().toISOString().slice(0, 10);
    for (const d of dates) {
      expect(Date.parse(d), `exception expires ${d} — re-check or renew it`).toBeGreaterThan(
        Date.parse(today),
      );
    }
  });
});
