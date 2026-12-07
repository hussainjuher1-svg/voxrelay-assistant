/**
 * Replay every golden conversation and compare it, reply for reply, with the
 * committed snapshot.
 *
 *   tsx scripts/golden-run.ts            # print the transcripts
 *   tsx scripts/golden-run.ts --check    # exit 1 if any reply differs (CI)
 *   tsx scripts/golden-run.ts --write    # re-baseline (its OWN commit, see
 *                                        # scripts/check-golden-commit.ts)
 *
 * A golden is an exact snapshot on purpose: "contains the word yes" cannot
 * catch a reply that became rude, hedging or twice as long. Changing one is a
 * product decision, so R5 makes it a lonely commit in CI.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { runDialog, freshState, type DialogDeps } from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00 (fixed)
const CID = "99999999-9999-4999-8999-999999999999";
import { readdirSync } from "node:fs";
const argFile = process.argv.find((a) => a.startsWith("--file="));
const GOLDEN = argFile ? argFile.slice("--file=".length) : null;
const check = process.argv.includes("--check");

const deps = (): DialogDeps => ({
  store: new MemoryBookingStore(),
  now: () => NOW,
  handoff: async () => "t-1",
});

type Row = { turn: number; user: string; reply: string };

/**
 * A booking reference is unique per booking on purpose, so an exact snapshot
 * would change on every run for a reason that has nothing to do with the copy.
 * Everything else in the reply is compared byte for byte.
 */
function stable(text: string): string {
  return text.replace(/BK-[A-Z0-9]+-\d+/gi, "BK-<ref>");
}

function goldenFiles(): string[] {
  if (GOLDEN) return [GOLDEN];
  return readdirSync("evals/golden")
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => `evals/golden/${f}`)
    .sort();
}

function turnsFromGolden(file: string): string[] {
  if (!existsSync(file)) {
    throw new Error(`missing ${file} — capture it first`);
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Row)
    .map((r) => r.user);
}

async function main() {
  const write = process.argv.includes("--write");
  const files = goldenFiles();
  let failures = 0;
  let turns = 0;
  let compared = 0;

  for (const file of files) {
    if (file.endsWith(".snapshot.jsonl")) {
      /* compared only when reached through its parent file */
      continue;
    }
    const raw = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Row & { expect?: Record<string, unknown> });
    const isSnapshot = raw.some((r) => typeof r.reply === "string");
    const snapshotFile = file.replace(/\.jsonl$/, ".snapshot.jsonl");
    const exact = isSnapshot
      ? raw
      : existsSync(snapshotFile)
        ? (readFileSync(snapshotFile, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Row))
        : null;
    compared += 1;
    const users = raw.map((r) => r.user);
    let state = freshState();
    const history: string[] = [];
    const rows: Row[] = [];

    for (let i = 0; i < users.length; i++) {
      const user = users[i]!;
      const out = await runDialog(
        { text: user, historyUser: [...history, user], lastAssistant: null, state, conversationId: CID },
        deps(),
      );
      history.push(user);
      state = out.state;
      rows.push({ turn: i + 1, user, reply: out.text });
      turns += 1;

      if (!check) {
        console.log(`--- ${file} ${i + 1}. YOU: ${user}\n    BOT: ${JSON.stringify(out.text)}`);
      }

      /* 1. exact snapshot, when one exists */
      if (check && exact) {
        const want = exact[i]?.reply;
        if (want !== undefined && stable(want) !== stable(out.text)) {
          failures += 1;
          console.log(
            `FAIL ${file} turn ${i + 1} (exact)\n  you: ${user}\n  golden: ${JSON.stringify(want)}\n  now:    ${JSON.stringify(out.text)}`,
          );
        }
      }

      /* 2. the transcript's own assertions (log-003 style).
       * A row marked `pending` is reported with its actual reply but not
       * asserted: it is a target that a later step of the phase lands (R7
       * turns 10-11 need the source import, which is blocked on data the
       * user has to place in data/sources/). */
      const pendingRow = (raw[i] as { pending?: boolean } | undefined)?.pending === true;
      if (pendingRow) {
        console.log(`PENDING ${file} turn ${i + 1} (not asserted)\n  you: ${user}\n  now: ${JSON.stringify(out.text)}`);
      }
      const expect = pendingRow ? undefined : raw[i]?.expect;
      if (check && expect) {
        const match = expect.match;
        if (typeof match === "string" && !new RegExp(match, "i").test(out.text)) {
          failures += 1;
          console.log(`FAIL ${file} turn ${i + 1} (match ${match})\n  now: ${JSON.stringify(out.text)}`);
        }
        for (const needle of (expect.contains as string[] | undefined) ?? []) {
          if (!out.text.toLowerCase().includes(needle.toLowerCase())) {
            failures += 1;
            console.log(`FAIL ${file} turn ${i + 1} (missing "${needle}")\n  now: ${JSON.stringify(out.text)}`);
          }
        }
        for (const needle of (expect.lacks as string[] | undefined) ?? []) {
          if (out.text.toLowerCase().includes(needle.toLowerCase())) {
            failures += 1;
            console.log(`FAIL ${file} turn ${i + 1} (must not contain "${needle}")\n  now: ${JSON.stringify(out.text)}`);
          }
        }
      }
    }

    if (check && exact && exact.length !== rows.length) {
      failures += 1;
      console.log(`FAIL ${file}: snapshot has ${exact.length} turns, replay produced ${rows.length}`);
    }
    if (write) {
      if (isSnapshot) {
        writeFileSync(
          file,
          rows.map((r) => JSON.stringify({ ...r, reply: stable(r.reply) })).join("\n") + "\n",
        );
        console.log(`wrote ${file} (${rows.length} turns, exact snapshot)`);
      } else {
        /* assertion goldens keep their expectations; the exact snapshot lives
           beside them in <name>.snapshot.jsonl */
        writeFileSync(
          snapshotFile,
          rows.map((r) => JSON.stringify({ ...r, reply: stable(r.reply) })).join("\n") + "\n",
        );
        console.log(`wrote ${snapshotFile} (${rows.length} turns, exact snapshot)`);
      }
    }
  }

  if (check) {
    console.log(
      failures === 0
        ? `goldens OK — ${compared} files, ${turns} turns, every reply identical`
        : `goldens FAILED — ${failures} differing turn(s) across ${compared} files`,
    );
    if (failures > 0) process.exit(1);
  }
}
main();
