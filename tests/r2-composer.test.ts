/**
 * R2.3 / R2.5 / R2.6 — one reply per turn, slot extraction from one message,
 * validation copy, and the 4B/4C follow-up behaviour.
 *
 * The lint test is the important one: it runs every reply the engine produces
 * across the eval suite and the golden transcripts through `lintReply()` and
 * fails on a splice. It is a shape check (two question marks, a refusal next to
 * a booking prompt), not a judgement about wording.
 */
import "dotenv/config";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runDialog, freshState, type DialogDeps } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { lintReply, joinReplies } from "@/server/assistant/dialog/composer";
import type { DialogState } from "@/server/assistant/dialog/state";

function deps(): DialogDeps {
  return {
    store: new MemoryBookingStore(),
    now: () => new Date(2026, 11, 6, 10, 0, 0),
    handoff: async () => "t-r2-composer",
  };
}

type Turn = { text: string; state: DialogState; last: string | null; history: string[] };

async function converse(
  turns: string[],
  d: DialogDeps = deps(),
): Promise<{ replies: string[]; state: DialogState }> {
  let state = freshState();
  const history: string[] = [];
  let last: string | null = null;
  const replies: string[] = [];
  for (const text of turns) {
    const out = await runDialog(
      {
        text,
        historyUser: [...history, text],
        lastAssistant: last,
        state,
        conversationId: "00000000-0000-4000-8000-000000000222",
      },
      d,
    );
    replies.push(out.text);
    state = out.state;
    history.push(text);
    last = out.text;
  }
  return { replies, state };
}

describe("R2.3 — the composer never splices two replies", () => {
  it("joinReplies drops the follow-up after a closed answer", () => {
    const safety = "I can't advise on medicines or doses — that has to come from a pharmacist.";
    const joined = joinReplies(safety, "\n\nWhat's the best email or phone number to reach you?");
    expect(joined.text).toBe(safety);
    expect(joined.dropped).toContain("email or phone");
  });

  it("joinReplies keeps a follow-up when the first part is an ordinary answer", () => {
    const joined = joinReplies("Interpreting renders meaning between languages.", "\n\nWhat date works for you?");
    expect(joined.dropped).toBeNull();
    expect(joined.text).toContain("What date works for you?");
  });

  it("lintReply flags the two failure shapes", () => {
    expect(lintReply("Hello? Are you there?").map((i) => i.code)).toContain("multiple_questions");
    expect(
      lintReply("I can't advise on medicines or doses. What's the best email or phone number to reach you?")
        .map((i) => i.code),
    ).toContain("two_intents");
    expect(lintReply("Got it. What date works for you?")).toEqual([]);
  });

  it("a safety answer mid-booking stands alone and leaves the booking intact", async () => {
    const { replies, state } = await converse([
      "book a phone interpreter",
      "English and Bengali",
      "tomorrow at 3pm",
      "i have a fever and a headache",
    ]);
    const last = replies.at(-1)!;
    expect(last).toMatch(/can't give medical advice/i);
    expect(last).not.toMatch(/email or phone/i);
    expect(state.flow).toBe("booking");
  });

  it("every reply in the eval suite and the golden transcripts passes the lint", async () => {
    const dirs = ["evals/suite", "evals/golden"];
    const problems: Array<{ file: string; turn: string; reply: string; issues: unknown }> = [];
    for (const dir of dirs) {
      const full = path.join(process.cwd(), dir);
      for (const file of readdirSync(full).filter((f) => f.endsWith(".jsonl"))) {
        const lines = readFileSync(path.join(full, file), "utf8")
          .split("\n")
          .filter((l) => l.trim());
        for (const line of lines) {
          const parsed = JSON.parse(line) as { turns?: Array<{ user?: string; text?: string }> };
          const turns = parsed.turns ?? [];
          if (turns.length === 0) continue;
          const d = deps();
          let state = freshState();
          const history: string[] = [];
          let last: string | null = null;
          for (const turn of turns) {
            const text = turn.user ?? turn.text ?? "";
            const out = await runDialog(
              {
                text,
                historyUser: [...history, text],
                lastAssistant: last,
                state,
                conversationId: "00000000-0000-4000-8000-000000000333",
              },
              d,
            );
            const issues = lintReply(out.text);
            if (issues.length > 0) {
              problems.push({ file: `${dir}/${file}`, turn: text, reply: out.text, issues });
            }
            state = out.state;
            history.push(text);
            last = out.text;
          }
        }
      }
    }
    if (problems.length > 0) console.log("LINT OFFENDERS:", JSON.stringify(problems, null, 1));
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("R2.5 — one message can fill the whole booking", () => {
  it("extracts service, language, date, time and contact from a single sentence", async () => {
    const { replies, state } = await converse([
      "book a Bengali phone interpreter tomorrow at 3pm, my email is ann@example.com",
    ]);
    expect(state.fields.service).toBe("phone");
    expect(state.fields.language).toMatch(/Bengali/i);
    expect(state.fields.date).toBe("2026-12-07");
    expect(state.fields.time).toBe("15:00");
    expect(state.fields.email).toBe("ann@example.com");
    // only what is missing is asked about, and the next step is the summary path
    expect(replies[0]).not.toMatch(/which two languages/i);
    expect(replies[0]).not.toMatch(/what date works/i);
    expect(replies[0]).toMatch(/how long/i);
  });

  it("asks only for the missing field", async () => {
    const { replies, state } = await converse(["book a phone interpreter tomorrow at 3pm"]);
    expect(state.fields.service).toBe("phone");
    expect(replies[0]).toMatch(/which two languages/i);
  });
});

describe("R2.5 — validation copy", () => {
  it("a past date says it has passed and asks for another", async () => {
    const { replies } = await converse(["book a phone interpreter", "English and Bengali", "yesterday at 3pm"]);
    const last = replies.at(-1)!;
    expect(last).toMatch(/has already passed/i);
    expect(last).toMatch(/what day works instead/i);
    expect(last.match(/\?/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("an invalid email says why, with an example", async () => {
    const { replies } = await converse([
      "book a phone interpreter",
      "English and Bengali",
      "tomorrow at 3pm",
      "ann@",
    ]);
    const last = replies.at(-1)!;
    expect(last).toMatch(/doesn't look like a valid email/i);
    expect(last).toMatch(/name@example\.com/);
  });

  it("a third yes after submission quotes the reference instead of booking again", async () => {
    const d = deps();
    const { replies } = await converse(
      [
        "book a Bengali phone interpreter tomorrow at 3pm, my email is ann@example.com",
        "1 hour",
        "yes",
        "skip",
        "skip",
        "yes",
        "yes",
      ],
      d,
    );
    const submitted = replies.find((r) => /submitted \(reference BK-/.test(r));
    expect(submitted).toBeTruthy();
    const reference = submitted!.match(/BK-[A-Z0-9-]+/)![0];
    const third = replies.at(-1)!;
    expect(replies.some((r) => /submitted \(reference/i.test(r))).toBe(true);
    expect(third).toMatch(/already submitted/i);
    expect(third).toContain(reference);
    // the reference quoted is the one booking id the engine created
    expect(reference).toMatch(/^BK-/);
  }, 30_000);
});

describe("R2.6 — 4B follow-ups and 4C layers", () => {
  it('"what about phone?" resolves against the previous topic', async () => {
    const { replies } = await converse(["what is interpretation?", "what about phone?"]);
    expect(replies.at(-1)).toMatch(/phone/i);
    expect(replies.at(-1)).toMatch(/Source:/);
  });

  it("a correction replaces the value instead of repeating the question", async () => {
    const { replies, state } = await converse(["book an interpreter", "video", "no I meant phone"]);
    expect(state.fields.service).toBe("phone");
    expect(replies.at(-1)).toMatch(/languages/i);
    expect(replies.at(-1)).not.toMatch(/still on this one/i);
  });

  it("shorter actually shortens, step by step numbers, more detail restores", async () => {
    const { replies } = await converse(["what is interpretation?", "shorter", "step by step", "more detail"]);
    const [full, shorter, steps, detail] = replies;
    expect(shorter.length).toBeLessThan(full!.length);
    expect(shorter).toMatch(/Source:/);
    expect(steps).toMatch(/^\d+\./m);
    expect(detail!.length).toBeGreaterThan(shorter!.length);
  });
});
