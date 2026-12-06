/**
 * Phase 3C (item 6) — eval/CSV runner isolation.
 *
 * The runner must run every question in a fresh session (no shared
 * counters/tickets/state) and must NEVER create a real ticket: its handoff
 * is a stub (`t-eval-N`) and it imports no DB.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  runDialog,
  freshState,
} from "../src/server/assistant/dialog/machine";
import {
  createEvalDeps,
  evalConversationId,
} from "../scripts/baseline-runner";

describe("eval runner isolation (Phase 3C item 6)", () => {
  it("createEvalDeps returns independent deps — no shared counters/tickets", async () => {
    const a = createEvalDeps();
    const b = createEvalDeps();
    const ta = await a.handoff!({ reason: "x", summary: "s" });
    const tb = await b.handoff!({ reason: "x", summary: "s" });
    expect(ta).toBe("t-eval-1");
    expect(tb).toBe("t-eval-1"); // independent counters, both stubs
    const ta2 = await a.handoff!({ reason: "x", summary: "s" });
    expect(ta2).toBe("t-eval-2");
    expect(await b.handoff!({ reason: "x", summary: "s" })).toBe("t-eval-2");
  });

  it("a forced handoff yields only stub ticket ids — never a real ticket", async () => {
    const deps = createEvalDeps();
    let state = freshState();
    const texts = ["pardon me", "pardon me", "pardon me"];
    for (const text of texts) {
      const out = await runDialog(
        {
          text,
          historyUser: [],
          lastAssistant: null,
          state,
          conversationId: evalConversationId(0),
        },
        deps,
      );
      state = out.state;
    }
    expect(state.handoffState).toBe("open");
    expect(state.handoffTicket).toMatch(/^t-eval-\d+$/);
  });

  it("each row runs in its own fresh session id", () => {
    expect(evalConversationId(0)).not.toBe(evalConversationId(1));
    expect(evalConversationId(7)).toMatch(/8000-0{11}7$/);
  });

  it("runner source never touches the DB (no db/supabase imports) and guards main()", () => {
    const src = readFileSync(
      new URL("../scripts/baseline-runner.ts", import.meta.url),
      "utf8",
    );
    expect(src).not.toMatch(/@\/db|supabase|drizzle|postgres/);
    expect(src).toMatch(/createEvalDeps\(\)/); // per-row fresh deps
    expect(src).toMatch(/import\.meta\.url === pathToFileURL/); // main guard
  });
});
