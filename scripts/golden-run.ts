/**
 * Phase 3D, step 0: replay the golden booking conversation deterministically.
 * Usage: npx tsx scripts/golden-run.ts [--write]
 *   --write  update evals/golden/booking-happy-path.jsonl with current replies
 * Without --write it just prints the transcript (replay for comparison).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { runDialog, freshState, type DialogDeps } from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00 (fixed)
const CID = "99999999-9999-4999-8999-999999999999";
const argFile = process.argv.find((a) => a.startsWith("--file="));
const GOLDEN = argFile ? argFile.slice("--file=".length) : "evals/golden/booking-happy-path.jsonl";

const deps = (): DialogDeps => ({
  store: new MemoryBookingStore(),
  now: () => NOW,
  handoff: async () => "t-1",
});

type Row = { turn: number; user: string; reply: string };

function turnsFromGolden(): string[] {
  if (!existsSync(GOLDEN)) {
    throw new Error(`missing ${GOLDEN} — capture it first`);
  }
  return readFileSync(GOLDEN, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Row)
    .map((r) => r.user);
}

async function main() {
  const write = process.argv.includes("--write");
  const users = turnsFromGolden();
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
    console.log(`--- ${i + 1}. YOU: ${user}\n    BOT: ${JSON.stringify(out.text)}`);
  }
  if (write) {
    writeFileSync(GOLDEN, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(`wrote ${GOLDEN}`);
  }
}
main();
