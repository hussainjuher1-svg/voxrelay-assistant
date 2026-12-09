/**
 * R15 — a signature must survive the reload it was made for.
 *
 * Sign-offs were already persisted, keyed by a hash of the document text. But
 * the document itself was React state only: after a refresh the page was empty
 * and the stored signatures pointed at a hash nothing displayed. The reviewer
 * saw "0 restored" for work that very much existed, and had to re-paste.
 *
 * The fix is twofold and the second half is the safety-critical one:
 *   - the analysed document is stored next to its hash and restored on mount;
 *   - the hash is still a hash of the SOURCE, so a document edited by one
 *     character has a different key and inherits nothing.
 *
 * Asserted here as a structural contract, since there is no browser in this
 * environment: the store exists, restore runs on mount, "start another
 * document" clears both keys, and no stored payload is ever sent to the server.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const RAW = readFileSync("src/app/sight-translation/page.tsx", "utf8");
/** strip comments: the prose above each helper names the APIs being asserted */
const SRC = RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("R15 — sight-translation document persistence", () => {
  it("keeps a document store, separate from the sign-off store", () => {
    expect(SRC).toContain('const DOC_STORE = "voxrelay-sight-doc-v1"');
    expect(SRC).toContain('const SIGN_STORE = "voxrelay-sight-signoffs-v1"');
    /* different keys, or clearing one would silently clear the other */
    expect(SRC).toMatch(/SIGN_STORE\s*=\s*"voxrelay-sight-signoffs-v1"/);
    expect(SRC).not.toMatch(/DOC_STORE\s*=\s*"voxrelay-sight-signoffs/);
  });

  it("restores the document on mount, with its own signatures", () => {
    expect(SRC).toMatch(/useEffect\(\(\) => \{[\s\S]*?loadDoc\(\)[\s\S]*?loadSignOffs\(stored\.hash\)[\s\S]*?\}, \[\]\)/);
  });

  it("writes the document when an analysis succeeds", () => {
    expect(SRC).toMatch(/saveDoc\(\{\s*hash,/);
    /* and it is written with the SAME hash the sign-offs use */
    expect(SRC).toMatch(/const saved = loadSignOffs\(hash\)[\s\S]{0,600}?saveDoc\(\{ hash,/);
  });

  it("clears both stores when starting another document", () => {
    expect(SRC).toContain("clearDoc();");
    /* the sign-off keys are hash-prefixed by design, so a reset drops the
       in-memory map and its hash pointer rather than enumerating localStorage */
    expect(SRC).toMatch(/setSignOffs\(\{\}\)[\s\S]{0,200}?setDocHash\(null\)/);
  });

  it("never sends stored content anywhere: the only fetch is the analysis POST", () => {
    const fetches = SRC.match(/fetch\(/g) ?? [];
    expect(fetches.length).toBe(2); // json + multipart, same endpoint
    for (const m of SRC.matchAll(/fetch\("([^"]+)"/g)) {
      expect(m[1]).toBe("/api/sight-translate");
    }
  });

  it("validates what it reads back before rendering it", () => {
    /* a corrupted or half-written entry must be treated as absent, not rendered */
    expect(SRC).toMatch(/Array\.isArray\(parsed\.document\.clauses\)/);
    expect(SRC).toMatch(/!parsed\.document\.stats/);
  });

  it("degrades without breaking when storage is blocked", () => {
    /* every storage call is wrapped: a throw would blank the page */
    for (const fn of ["loadDoc", "saveDoc", "clearDoc", "loadSignOffs", "saveSignOffs"]) {
      expect(SRC, fn).toMatch(new RegExp(`function ${fn}\\([^)]*\\)[^{]*\\{[\\s\\S]*?try\\s*\\{`));
    }
  });
});
