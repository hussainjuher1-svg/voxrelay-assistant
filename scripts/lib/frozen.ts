/**
 * R5 — is the held-out set still the one that was frozen?
 *
 * Used by `npm run eval` (hard failure) and by the CLI `freeze-heldout.ts`.
 * The comparison is a sha256 of each file against evals/heldout/FROZEN.sha256.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export function verifyFrozen(): { ok: boolean; message: string; files: number } {
  const dir = path.join(process.cwd(), "evals", "heldout");
  const manifest = path.join(dir, "FROZEN.sha256");
  if (!existsSync(manifest)) {
    return { ok: false, message: "evals/heldout/FROZEN.sha256 is missing", files: 0 };
  }
  const recorded = new Map(
    readFileSync(manifest, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, file] = line.split(/\s+/);
        return [file!, sha!] as const;
      }),
  );
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  const problems: string[] = [];
  for (const file of files) {
    const sha = createHash("sha256").update(readFileSync(path.join(dir, file))).digest("hex");
    const want = recorded.get(file);
    if (!want) problems.push(`${file} is not in the frozen manifest`);
    else if (want !== sha) problems.push(`${file} changed since it was frozen`);
  }
  for (const file of recorded.keys()) {
    if (!files.includes(file)) problems.push(`${file} is in the manifest but missing`);
  }
  return {
    ok: problems.length === 0,
    message: problems.length === 0 ? "held-out set unchanged" : problems.join("; "),
    files: files.length,
  };
}
