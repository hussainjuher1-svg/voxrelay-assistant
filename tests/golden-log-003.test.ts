/**
 * Phase 3E, STEP 0: the failing transcript (evals/golden/log-003.jsonl)
 * replayed as a regression test. Each row carries what the reply must
 * look like AFTER this phase (contains / lacks / match).
 *
 * Rows flagged `pending: true` in the golden file were still failing at the
 * time this test was added. The flag is how the phase was landed in small
 * commits: each step cleared its own rows, and the last step removed every
 * pending flag. A pending row is reported (with its actual reply) but not
 * asserted, so the suite stays green between steps.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  runDialog,
  freshState,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00
const CID = "33333333-3333-4333-8333-333333333333";
const GOLDEN = path.join(process.cwd(), "evals", "golden", "log-003.jsonl");

type Row = {
  turn: number;
  user: string;
  pending?: boolean;
  expect: {
    contains?: string[];
    lacks?: string[];
    match?: string;
    note?: string;
  };
};

function rows(): Row[] {
  return readFileSync(GOLDEN, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Row);
}

const pending: string[] = [];

describe("golden transcript log-003 (failing log replayed)", () => {
  it("replays every turn and matches its expected reply shape", async () => {
    const store = new MemoryBookingStore();
    const handoffs: Array<{ reason: string; summary: string }> = [];
    const deps: DialogDeps = {
      store,
      now: () => NOW,
      handoff: async (a) => {
        handoffs.push(a);
        return `t-${handoffs.length}`;
      },
    };
    let state = freshState();
    const history: string[] = [];
    const seen: string[] = [];

    for (const row of rows()) {
      const out = await runDialog(
        {
          text: row.user,
          historyUser: [...history, row.user],
          lastAssistant: null,
          state,
          conversationId: CID,
        },
        deps,
      );
      history.push(row.user);
      state = out.state;
      seen.push(`${row.turn}. YOU: ${row.user}\n   BOT: ${JSON.stringify(out.text)}`);

      if (row.pending) {
        pending.push(`${row.turn} (${row.expect.note ?? ""})`);
        continue;
      }
      const label = `turn ${row.turn} (${row.user})`;
      expect(out.text.trim().length, label).toBeGreaterThan(0);
      for (const s of row.expect.contains ?? []) {
        expect(out.text, `${label} must contain ${JSON.stringify(s)}`).toContain(s);
      }
      for (const s of row.expect.lacks ?? []) {
        expect(out.text, `${label} must NOT contain ${JSON.stringify(s)}`).not.toContain(s);
      }
      if (row.expect.match) {
        expect(out.text, `${label} must match ${row.expect.match}`).toMatch(
          new RegExp(row.expect.match, "i"),
        );
      }
    }

    // never a silent handoff ticket in this transcript (asserted once every
    // pending row has been implemented)
    if (pending.length === 0) {
      expect(handoffs.length, "no ticket should be filed in this transcript").toBe(0);
    }
    // keep the actual replies visible in verbose runs
    if (process.env.SHOW_TRANSCRIPT) console.log(seen.join("\n"));
  });
});
