/**
 * R9 — the topic registry and the no-dead-end rule.
 *
 * Three things are being protected here:
 *
 *   1. The registry cannot drift from the knowledge base: every entry id a
 *      topic points at must exist, and a topic with no entry ids must not be
 *      claimed as "has content".
 *   2. Every menu is registry-driven: 4-6 topics that have content, rotated,
 *      plus "Something else" — and never the same six twice in a row.
 *   3. A reply never offers a menu of two in prose. Buttons carry the choice,
 *      except for a real yes/no.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { getKnowledge } from "@/server/assistant/knowledge/loader";
import { freshState, runDialog } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";
import {
  allTopics,
  closestWithContent,
  contentTopics,
  groupMenu,
  matchGroup,
  matchTopic,
  statusCounts,
  topicMenu,
} from "@/server/assistant/topics/registry";

function deps() {
  return {
    store: new MemoryBookingStore(),
    rateLimiter: { allow: () => true },
    knowledge: (q: string, prev?: string) => {
      const a = knowledgeReply(q, prev);
      return a ? { text: a.text, debug: a.debug } : null;
    },
    handoff: async () => "TKT-R9",
  } as never;
}

type Turn = {
  text: string;
  quickReplies?: string[];
  intent: string;
  state: unknown;
};

async function session(
  messages: string[],
  conversationId = "99999999-9999-4999-8999-999999999999",
): Promise<Turn[]> {
  let state = freshState();
  let last = "";
  const out: Turn[] = [];
  for (const m of messages) {
    const r = await runDialog(
      { text: m, historyUser: [m], lastAssistant: last, state, conversationId },
      deps(),
    );
    state = r.state;
    last = r.text;
    out.push({ text: r.text, quickReplies: r.quickReplies, intent: r.debug.intent, state });
  }
  return out;
}

const yesNoPairs = [
  "Book an interpreter|No thanks",
  "Start a booking|No thanks",
  "Yes, request it|No, choose another",
  "Yes|No",
];

describe("R9 §1 — the registry", () => {
  it("seeds the nine groups and thirty-six topics", () => {
    const counts = statusCounts();
    expect(counts.total).toBe(36);
    expect(counts.byGroup).toHaveLength(9);
    expect(counts.byGroup.map((g) => g.group)).toEqual([
      "Core skills",
      "Modes",
      "Medical terminology",
      "Ethics and conduct",
      "Hard moments",
      "Preparation",
      "Culture and language",
      "Wellbeing and career",
      "VoxRelay",
    ]);
  });

  it("has content only where an approved entry exists", () => {
    const ids = new Set(getKnowledge().entries.map((e) => e.id));
    for (const t of allTopics()) {
      if (t.status === "has_content") {
        expect(t.entryIds.length, `${t.id} claims content with no entry`).toBeGreaterThan(0);
        for (const id of t.entryIds) {
          expect(ids.has(id), `${t.id} points at a missing entry ${id}`).toBe(true);
        }
      } else {
        expect(t.entryIds, `${t.id} is ${t.status} but lists entries`).toEqual([]);
      }
    }
  });

  it("counts by status, and reports the empty topics honestly", () => {
    const c = statusCounts();
    expect(c.has_content).toBe(16);
    expect(c.draft_only).toBe(15);
    expect(c.none).toBe(5);
    expect(c.has_content + c.draft_only + c.none).toBe(c.total);
    expect(matchTopic("certification and career")?.topic.status).toBe("draft_only");
  });

  it("does not claim a topic the bot cannot answer from an entry", () => {
    /* "note taking" is a draft row in the review sheets, nothing more */
    expect(matchTopic("note taking")?.topic.status).toBe("draft_only");
    expect(matchTopic("bad news")?.topic.status).toBe("none");
    expect(matchTopic("sight translation")?.topic.status).toBe("has_content");
  });

  it("matches a group by name", () => {
    expect(matchGroup("Core skills")?.id).toBe("core-skills");
    expect(matchGroup("modes")?.id).toBe("modes");
  });
});

describe("R9 §2 — menus", () => {
  it("offers four to six topics plus Something else, all with content", () => {
    const buttons = topicMenu({ seedText: "conv", turn: 1 });
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    expect(buttons.length).toBeLessThanOrEqual(7);
    expect(buttons.at(-1)).toBe("Something else");
    const labels = new Set(contentTopics().map((t) => t.label));
    for (const b of buttons.slice(0, -1)) expect(labels.has(b), b).toBe(true);
  });

  it("rotates: two consecutive menus are not the same set", () => {
    const a = topicMenu({ seedText: "conv", turn: 1 }).slice(0, -1).sort().join("|");
    const b = topicMenu({ seedText: "conv", turn: 2 }).slice(0, -1).sort().join("|");
    expect(a).not.toBe(b);
  });

  it("never offers a topic that already dead-ended in this session", () => {
    const buttons = topicMenu({ seedText: "conv", turn: 1, exclude: ["symptoms"] });
    expect(buttons).not.toContain("Symptoms");
  });

  it("the group list is the entry point for 'what can you do'", () => {
    const groups = groupMenu();
    expect(groups).toContain("Modes");
    expect(groups.at(-1)).toBe("Something else");
  });
});

describe("R9 §2 — the eight replay messages", () => {
  const messages = [
    "next",
    "more",
    "options",
    "what else can you help with",
    "i need more options",
    "note taking",
    "what about memory",
    "how do I handle a long speaker",
  ];

  it("each one gives either topic buttons or an honest missing-topic reply", async () => {
    const turns = await session(messages);
    for (const [i, t] of turns.entries()) {
      const asked = messages[i]!;
      const buttons = t.quickReplies ?? [];
      const honest = /still adding it/i.test(t.text);
      expect(
        buttons.length >= 5 || honest,
        `${asked} -> ${JSON.stringify(t.text.slice(0, 80))} buttons=${JSON.stringify(buttons)}`,
      ).toBe(true);
      /* nothing dead-ends: every one of the eight offers a way forward */
      expect(buttons.length, `${asked} offered no buttons`).toBeGreaterThanOrEqual(4);
      expect(buttons.at(-1), `${asked} ends with Something else`).toBe("Something else");
    }
  });

  it("never shows the same menu twice in a row", async () => {
    const turns = await session(["options", "i need more options", "options"]);
    for (let i = 1; i < turns.length; i++) {
      const prev = (turns[i - 1]!.quickReplies ?? []).slice(0, -1).sort().join("|");
      const now = (turns[i]!.quickReplies ?? []).slice(0, -1).sort().join("|");
      expect(now, `menu repeated at turn ${i + 1}`).not.toBe(prev);
    }
  });

  it("a missing topic says so, queues the topic id, and offers three that exist", async () => {
    const [t] = await session(["note taking"]);
    expect(t!.text).toMatch(/don't have note-taking written up yet/i);
    expect(t!.text).toMatch(/logged that you asked/i);
    const state = t!.state as { seenTopics: string[] };
    expect(state.seenTopics).toContain("note-taking");
    const near = t!.quickReplies ?? [];
    expect(near.slice(0, 3)).toHaveLength(3);
    const labels = new Set(contentTopics().map((x) => x.label));
    for (const b of near.slice(0, 3)) expect(labels.has(b), b).toBe(true);
  });

  it("a topic that exists is answered from its entry, with its source", async () => {
    const [t] = await session(["sight translation"]);
    expect(t!.text).toMatch(/sight translation is when a written document/i);
    expect(t!.text).toMatch(/Source: Services/);
  });

  it("the booking flow survives every one of these messages", async () => {
    const turns = await session([
      "i want to book an interpreter",
      "video",
      "next",
      "options",
      "note taking",
      "English and Bengali",
      "more",
      "tomorrow at 3pm",
    ]);
    /* the flow never abandons the question it was on: each interjection is
     * answered with a hold (or, on the repeat, a re-worded hold) and the
     * pending question again */
    for (const i of [2, 3, 4, 6]) {
      expect(turns[i]!.text, `turn ${i + 1}`).toMatch(
        /finish the booking|Which two languages|What date|email or phone|which two languages/i,
      );
      expect(turns[i]!.text).not.toMatch(/still adding it|Pick a group|what I cover/i);
    }
    /* and the slot was not poisoned by the interjections */
    expect(turns[5]!.text).toMatch(/Got it: English and Bengali/);
    expect(turns[7]!.text).toMatch(/email or phone/i);
    for (const t of turns) {
      const state = t.state as { flow: string };
      expect(state.flow).toBe("booking");
    }
  });
});

describe("R9 §5 — no reply offers a menu of two", () => {
  const TWO_OPTION = /\b(?:about|with|between)\s+[^.?!,;]{2,40}?\s+or\s+[^.?!,;]{2,40}?[?.]/i;

  it("no intent variant puts two options inside the sentence", () => {
    const dir = path.join(process.cwd(), "src", "server", "assistant", "rules", "intents");
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
      const raw = parse(readFileSync(path.join(dir, file), "utf8")) as {
        variants?: Record<string, string[]>;
      };
      for (const [tone, list] of Object.entries(raw.variants ?? {})) {
        for (const line of list) {
          if (TWO_OPTION.test(line)) offenders.push(`${file} [${tone}]: ${line}`);
        }
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("no reply in a wide scripted session carries a two-button menu that is not yes/no", async () => {
    const turns = await session([
      "hi",
      "what can you do",
      "next",
      "options",
      "note taking",
      "how to book",
      "what is tubercolusis",
      "asdfghjkl",
      "this is useless",
      "talk to a human",
      "what languages do you support",
      "what is the cancellation policy",
    ]);
    for (const t of turns) {
      const b = t.quickReplies ?? [];
      if (b.length === 2) {
        const pair = b.join("|");
        expect(yesNoPairs, `two buttons, not a yes/no: ${pair}`).toContain(pair);
      }
    }
  });

  it("the old hard-coded pair is gone from the fallbacks", async () => {
    const turns = await session(["next", "options", "asdfghjkl"]);
    for (const t of turns) {
      expect(t.text).not.toMatch(/interpreting profession/);
      expect(t.text).not.toMatch(/nothing to continue/i);
    }
  });
});

describe("R9 §4 — the review sheets are draft, and only draft", () => {
  const dir = path.join(process.cwd(), "knowledge", "review-sheets", "r9");

  it("has one sheet per group, with the six agreed columns", () => {
    const files = readdirSync(dir).filter((f) => f.endsWith(".csv"));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      const lines = readFileSync(path.join(dir, f), "utf8")
        .split("\n")
        .filter((l) => l.trim() && !l.startsWith("#"));
      expect(lines[0]).toBe("topic,outline,draft,reviewer,decision,corrected_text");
    }
  });

  it("is labelled draft everywhere, and nobody is recorded as having reviewed it", () => {
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv"))) {
      const head = readFileSync(path.join(dir, f), "utf8").split("\n")[0]!;
      expect(head).toMatch(/DRAFT — not served/);
    }
    /* no row claims a reviewer, and every decision is still the word draft */
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv"))) {
      for (const line of readFileSync(path.join(dir, f), "utf8").split("\n").slice(2)) {
        if (!line.trim()) continue;
        const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) ?? [];
        const clean = cells.map((c) => c.replace(/,$/, "").replace(/^"|"$/g, ""));
        expect(clean[3], `reviewer set in ${f}`).toBe("");
        expect(clean[4], `decision set in ${f}`).toBe("draft");
      }
    }
  });

  it("lists every topic that has no content, and nothing else", () => {
    const listed = new Set<string>();
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv"))) {
      for (const line of readFileSync(path.join(dir, f), "utf8").split("\n").slice(2)) {
        if (!line.trim()) continue;
        listed.add(line.split(",")[0]!.replace(/^"|"$/g, ""));
      }
    }
    const missing = allTopics().filter((t) => t.status !== "has_content").map((t) => t.label);
    expect([...listed].sort()).toEqual(missing.sort());
  });
});

describe("R9 §3 — nearest topics for a missing one", () => {
  it("offers three topics that have content, nearest first", () => {
    const topic = matchTopic("note taking")!.topic;
    const near = closestWithContent(topic, 3);
    expect(near).toHaveLength(3);
    for (const t of near) expect(t.status).toBe("has_content");
  });

  it("never offers the missing topic itself", () => {
    for (const t of allTopics()) {
      const near = closestWithContent(t, 3);
      expect(near.map((x) => x.id)).not.toContain(t.id);
    }
  });
});
