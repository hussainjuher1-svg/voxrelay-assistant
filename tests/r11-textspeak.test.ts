/**
 * R11 — text-speak, and the "no" that means yes.
 *
 * Both were live-transcript bugs, not theory:
 *
 *   "do u support french"  → "I don't have that information — nothing in the
 *                             approved material answers “do u support french”"
 *   "no i need that"       → "No worries — anything else I can help with?"
 *                            (and, before the language fix, "French and Thai")
 *
 * The answers are checked against `data/languages.yaml`, because French is
 * requestable and Thai is confirmed — that is the whole point of the reply.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { expandTextspeak } from "@/server/assistant/dialog/routing/textspeak";
import { findLanguageMentions } from "@/server/assistant/dialog/languagePair";
import { isNeedAfterNo, isColdStartLanguageAsk } from "@/server/assistant/rules/precedence";
import { isNegativeCue } from "@/server/assistant/rules/precedence";
import { freshState, runDialog } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";

function deps() {
  return {
    store: new MemoryBookingStore(),
    rateLimiter: { allow: () => true },
    knowledge: (q: string, prev?: string) => {
      const a = knowledgeReply(q, prev);
      return a ? { text: a.text, debug: a.debug } : null;
    },
    handoff: async () => "TKT-R11",
  } as never;
}

async function play(script: string[]) {
  const d = deps();
  let state = freshState();
  const history: string[] = [];
  let last: string | null = null;
  const turns: Array<{ reply: string; state: typeof state }> = [];
  for (const text of script) {
    history.push(text);
    const r = await runDialog(
      {
        text,
        historyUser: history,
        lastAssistant: last,
        state,
        conversationId: "70000000-0000-4000-8000-000000000011",
      } as never,
      d,
    );
    state = r.state;
    last = r.text;
    turns.push({ reply: r.text, state });
  }
  return turns;
}

describe("R11 — text-speak", () => {
  it("expands the closed list and nothing else", () => {
    expect(expandTextspeak("do u support french")).toBe("do you support french");
    expect(expandTextspeak("r u open")).toBe("are you open");
    expect(expandTextspeak("whats ur price")).toBe("what is your price");
    expect(expandTextspeak("pls tell me")).toBe("please tell me");
    // words that merely contain an abbreviation are untouched
    expect(expandTextspeak("urgent uhura")).toBe("urgent uhura");
    // language names are untouched
    expect(expandTextspeak("urdu and thai")).toBe("urdu and thai");
  });

  it("makes \"do u support french\" a language question, not a miss", async () => {
    expect(isColdStartLanguageAsk(expandTextspeak("do u support french"))).toBe(true);
    const turns = await play(["do u support french"]);
    const reply = turns[0]!.reply;
    expect(reply).not.toMatch(/nothing in the approved material|didn't follow|didn't catch/i);
    expect(reply).toMatch(/French/i);
    expect(reply).toMatch(/request/i);
    expect(turns[0]!.state.fields.language).toBe("French");
  });

  it("answers \"r u open\" as a place/hours question rather than a miss", async () => {
    const turns = await play(["r u open"]);
    expect(turns[0]!.reply).not.toMatch(/nothing in the approved material/i);
  });
});

describe("R11 — \"no i need that\"", () => {
  it("reads the no as a disagreement with the limitation", () => {
    expect(isNeedAfterNo("no i need that")).toBe(true);
    expect(isNeedAfterNo("no, i still need it")).toBe(true);
    expect(isNegativeCue("no i need that")).toBe(true); // the strict cue still says no
    expect(isNeedAfterNo("no thanks")).toBe(false);
    expect(isNeedAfterNo("no, i need to cancel")).toBe(true); // handled by intent, not silently
  });

  it("keeps the language and repeats the offer instead of clearing to \"anything else\"", async () => {
    const turns = await play(["i need french", "no i need that"]);
    const reply = turns[1]!.reply;
    expect(reply).not.toMatch(/anything else|all good/i);
    expect(reply).toMatch(/French/i);
    expect(reply).toMatch(/request/i);
    expect(turns[1]!.state.fields.language).toBe("French");
  });

  it("never invents a second language out of the word \"that\"", () => {
    expect(findLanguageMentions("no i need that")).toHaveLength(0);
    expect(findLanguageMentions("i need that")).toHaveLength(0);
    expect(findLanguageMentions("i need thai")).toHaveLength(1);
  });
});

describe("textspeak never rewrites an opaque identifier", () => {
  /* The bug, found in CI rather than here because it is a lottery: a generated
     booking reference is random, and only references containing a token that is
     also a chat abbreviation were ever hit. `BK-MXF6FE8U-C` contains the letter
     run "U", the whole-word expansion turned it into `BK-MXF6FE8YOU-C`, the
     lookup missed, and the assistant told a person with a real booking that it
     could not find one — intermittently, in 26 of 400 runs once reproduced. */
  it("leaves a booking reference byte-identical", () => {
    for (const ref of [
      "BK-MXF6FE8U-C",
      "BK-1U2R3-4", // u and r
      "BK-XRUID4-2", // r, and the run "id"
      "BK-THX1FO2-9", // thx
      "bk-mxf6fe8u-c", // lower case, as some people retype it
    ]) {
      expect(expandTextspeak(ref)).toBe(ref);
    }
  });

  it("leaves a reference intact inside a sentence, and still expands the prose", () => {
    expect(expandTextspeak("pls check BK-ABC12U3D-7 b4 friday")).toBe(
      "please check BK-ABC12U3D-7 b4 friday",
    );
    expect(expandTextspeak("pls check my booking, thx")).toBe(
      "please check my booking, thanks",
    );
    expect(expandTextspeak("thx, my ref is BK-1U2R3-4")).toBe(
      "thanks, my ref is BK-1U2R3-4",
    );
  });

  it("leaves emails and URLs intact", () => {
    expect(expandTextspeak("user@example.com")).toBe("user@example.com");
    expect(expandTextspeak("see https://example.com/u?id=7")).toBe(
      "see https://example.com/u?id=7",
    );
  });

  it("still expands the words it exists for", () => {
    expect(expandTextspeak("do u support french")).toBe("do you support french");
    expect(expandTextspeak("r u open")).toBe("are you open");
    expect(expandTextspeak("whats ur price")).toBe("what is your price");
  });
});
