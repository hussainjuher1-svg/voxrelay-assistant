/**
 * The live transcript, replayed turn by turn.
 *
 * A real session went like this, and every one of the middle two turns failed:
 *
 *   1. "What languages do you support?"                        → answered
 *   2. "i need spanish and english"                            → "Sorry, I keep missing this…"
 *   3. "just do that and i need that very much"                → "Did you mean nothing yet or no?"
 *   4. "is the interpreter are certified and qualified…"       → "Great — I can set that up."
 *                                                                 + the setting question again
 *
 * Turn 2 is now a lookup in `data/languages.yaml`; turn 3 is a yes to the offer
 * turn 2 made; turn 4 is a question about the service, answered from the
 * approved material *or* honestly declined — never converted into a booking
 * slot. Turn 4 is asserted as "answered from a source OR honest miss", because
 * the approved material contains no statement about certification: inventing one
 * is exactly what this project forbids. When a human adds that entry, the test
 * tightens to require the source.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { freshState, runDialog } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";
import { prepareQuery } from "@/server/assistant/knowledge/embeddings";
import type { DialogState } from "@/server/assistant/dialog/state";

const SCRIPT = [
  "What languages do you support?",
  "i need spanish and english",
  "just do that and i need that very much",
  "is the interpreter are certified and qualified for interpretation",
];

type Turn = { reply: string; state: DialogState };

async function play(script: string[]): Promise<Turn[]> {
  const deps = {
    store: new MemoryBookingStore(),
    rateLimiter: { allow: () => true },
    knowledge: (q: string, prev?: string) => {
      const a = knowledgeReply(q, prev);
      return a ? { text: a.text, debug: a.debug } : null;
    },
    handoff: async () => "TKT-LIVE",
  } as never;
  let state = freshState();
  const history: string[] = [];
  let last: string | null = null;
  const turns: Turn[] = [];
  for (const text of script) {
    await prepareQuery(text);
    history.push(text);
    const r = await runDialog(
      {
        text,
        historyUser: history,
        lastAssistant: last,
        state,
        conversationId: "60000000-0000-4000-8000-000000000001",
      } as never,
      deps,
    );
    state = (r as { state: DialogState }).state;
    last = (r as { text?: string }).text ?? null;
    turns.push({ reply: last ?? "", state });
  }
  return turns;
}

describe("R9 — the live transcript", () => {
  it("answers all four turns, and the two that used to fail no longer do", async () => {
    const turns = await play(SCRIPT);

    /* 1 — the language list comes from the registry, not from a guess */
    expect(turns[0]!.reply).toMatch(/English/);
    expect(turns[0]!.reply).not.toMatch(/didn't follow|keep missing/i);

    /* 2 — "i need spanish and english" is a lookup: one is confirmed, the other
     *     is a request, and the reply asks before starting a booking */
    expect(turns[1]!.reply).not.toMatch(/keep missing|didn't follow/i);
    expect(turns[1]!.reply).toMatch(/Spanish/i);
    expect(turns[1]!.reply).toMatch(/confirmed/i);
    expect(turns[1]!.reply).toMatch(/\?/);
    expect(turns[1]!.state.fields.language).toMatch(/Spanish/i);

    /* 3 — "just do that and i need that very much" is a yes, and the booking
     *     starts with the languages already filled in */
    expect(turns[2]!.reply).not.toMatch(/Did you mean/i);
    expect(turns[2]!.state.flow).toBe("booking");
    expect(turns[2]!.reply).toMatch(/on-site, phone, or video/i);
    expect(turns[2]!.state.fields.language).toMatch(/Spanish/i);

    /* 4 — a service question mid-booking is answered or declined, never turned
     *     into a slot. "Great — I can set that up." + the same question is the
     *     failure this asserts against. */
    const turn4 = turns[3]!.reply;
    expect(turn4).not.toMatch(/Great — I can set that up/i);
    const answered = /\n\nSource: /.test(turn4);
    const declinedHonestly = /I don't have that information/i.test(turn4);
    expect({ answered, declinedHonestly }).toMatchObject(
      answered ? { answered: true } : { declinedHonestly: true },
    );
    /* and the booking is still alive */
    expect(turns[3]!.state.flow).toBe("booking");
  });

  it("keeps the language answer out of the way of a real booking request", async () => {
    /* "book a spanish interpreter" is a booking, and must not be answered with
     * the availability paragraph instead of starting the flow */
    const turns = await play(["book a spanish interpreter"]);
    expect(turns[0]!.state.flow).toBe("booking");
    /* not the cold-start availability paragraph — the booking flow owns it */
    expect(turns[0]!.reply).not.toMatch(/^English is confirmed/i);
    expect(turns[0]!.reply).toMatch(/Spanish/i);
  });
});
