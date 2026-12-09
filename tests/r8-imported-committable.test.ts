/**
 * Imported source JSON must be committable, and the raw source must not be.
 *
 * These two rules pull in opposite directions and are easy to break while
 * "tidying" .gitignore:
 *
 *   knowledge/imported/<source>.json   the parsed, reviewable, diffable output
 *                                      of `npm run import:sources`. It is what
 *                                      the bot serves under R8_CORPUS=1, so if
 *                                      it cannot be committed the feature only
 *                                      exists on one laptop.
 *   data/sources/<id>/*.xml            a ~29 MB build INPUT that NLM
 *                                      regenerates. It is not source of truth
 *                                      and does not belong in git history.
 *   data/sources/<id>/LICENCE.md       must be committed: it is the licence
 *                                      proof, and it is the reason the import
 *                                      is allowed to exist at all.
 *
 * A blanket `data/*` ignore once caught the LICENCE file along with the XML,
 * which would have shipped the import with no recorded permission. These
 * assertions use `git check-ignore`, so they test the actual ignore engine
 * rather than a hand-copied pattern.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";

/** true when git would ignore the path (i.e. it cannot be committed as-is). */
function ignored(path: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "-q", path], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

describe("R8 — imported knowledge is committable, raw sources are not", () => {
  it("a parsed import CAN be committed", () => {
    expect(ignored("knowledge/imported/medlineplus-health-topics.json")).toBe(false);
  });

  it("the raw source file CANNOT be committed", () => {
    expect(ignored("data/sources/medlineplus-health-topics/mplus_topics.xml")).toBe(true);
  });

  it("the licence record CAN be committed", () => {
    /* this is the one that matters most: an import without its licence on
     * record is an import nobody can justify later */
    expect(ignored("data/sources/medlineplus-health-topics/LICENCE.md")).toBe(false);
    expect(ignored("data/sources/README.md")).toBe(false);
  });
});
